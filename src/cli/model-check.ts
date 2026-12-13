/**
 * Local-model check for the settings walk (init More and `facthouse settings`):
 * what an Ollama host says each listed model is, the measured recommendation,
 * and — on an explicit yes — the context the chosen model gets. Kept out of
 * init-wizard.ts, which names no engine config.
 */

import { HTTP_EXTRACT_MIN_WINDOW, RECOMMENDED_LOCAL_MODEL } from "../types/config.js";
import { isEmbedOnlyModel, ollamaModelKey, type OllamaLoadedRow } from "../intelligence/http.js";
import { modelKind, type ModelKind, type OllamaCheck } from "../intelligence/ollama-check.js";
import { INIT_PROMPTS } from "./init-knobs.js";
import { yesNo, type InitIo } from "./init-wizard.js";

export type { OllamaCheck };

/** What the host said about the models it lists (model check). */
export interface LocalModelSurvey {
  /** The host answered GET /api/version like Ollama. */
  ollama: boolean;
  /** Every listed id (embedding models included). */
  ids: string[];
  /** Per id, what the host reported; absent when the host is not Ollama. */
  kinds: Map<string, ModelKind>;
  /** The ids offered as chat models. */
  chat: string[];
}

/**
 * Before the local-model question: ask an Ollama host what each listed model
 * is, hide embedding models, warn on vision and thinking ones, and name the
 * measured model (with its pull command when missing). Any other host, or a
 * non-TTY walk: today's list (names that look like embedding models hidden),
 * no network beyond the existing /models probe.
 */
export async function surveyLocalModels(
  io: InitIo,
  check: OllamaCheck | undefined,
  baseUrl: string,
  ids: string[],
): Promise<LocalModelSurvey> {
  const plain: LocalModelSurvey = {
    ollama: false,
    ids,
    kinds: new Map(),
    chat: ids.filter((id) => !isEmbedOnlyModel(id)),
  };
  if (!check || !io.isTTY) return plain;
  const version = await check.version(baseUrl);
  if (version == null) {
    io.write(INIT_PROMPTS.modelCheckNoHost);
    return plain;
  }
  const caps = await Promise.all(ids.map((id) => check.capabilities(baseUrl, id)));
  const kinds = new Map<string, ModelKind>();
  ids.forEach((id, i) => kinds.set(id, modelKind(caps[i] ?? null)));
  const chat = ids.filter((id) => {
    const kind = kinds.get(id);
    // Unknown or unread: the host did not say, so keep today's list rule; never a capability guess.
    return kind === "unknown" || kind === "unread" ? !isEmbedOnlyModel(id) : kind !== "embedding";
  });
  const unknown = chat.filter((id) => kinds.get(id) === "unknown");
  if (unknown.length > 0) io.write(INIT_PROMPTS.modelCheckUnknown(version, unknown));
  const unread = chat.filter((id) => kinds.get(id) === "unread");
  if (unread.length > 0) io.write(INIT_PROMPTS.modelCheckUnread(unread));
  for (const id of chat) {
    const kind = kinds.get(id);
    if (kind === "vision") io.write(INIT_PROMPTS.modelCheckVision(id));
    else if (kind === "thinking") io.write(INIT_PROMPTS.modelCheckThinking(id));
  }
  const want = ollamaModelKey(RECOMMENDED_LOCAL_MODEL);
  io.write(INIT_PROMPTS.modelCheckRecommend(ids.some((id) => ollamaModelKey(id) === want)));
  return { ollama: true, ids, kinds, chat };
}

/**
 * After the local-model question, on an Ollama host only: say how to install
 * the chosen model when it is not there; otherwise read the context it gets
 * and whether it fits on the GPU (GET /api/ps), naming the fix. A copy another
 * program loaded is only described (no verdict: Facthouse's calls may get a
 * different context). Otherwise the model is loaded only on an explicit yes
 * and unloaded straight after (`keep_alive: 0`), so the check leaves nothing
 * loaded. Never changes the host's settings. (The vision or
 * thinking warning was already given for every listed model.)
 */
export async function checkChosenLocalModel(
  io: InitIo,
  check: OllamaCheck | undefined,
  baseUrl: string,
  model: string,
  survey: LocalModelSurvey,
  platform: NodeJS.Platform,
): Promise<void> {
  if (!check || !survey.ollama || !io.isTTY) return;
  const key = ollamaModelKey(model);
  const id = survey.ids.find((x) => ollamaModelKey(x) === key);
  if (id === undefined) {
    io.write(INIT_PROMPTS.modelCheckNotInstalled(model));
    return;
  }
  const before = await check.loaded(baseUrl, id);
  if (before === "failed") {
    io.write(INIT_PROMPTS.modelCheckPsUnread);
    return;
  }
  if (before != null) {
    io.write(INIT_PROMPTS.modelCheckLoadedElsewhere(model, before.window));
    return;
  }
  for (;;) {
    const yn = yesNo(await io.question(INIT_PROMPTS.modelCheckLoad(model)), "no");
    if (yn === "retry") continue;
    if (yn === "no") return;
    break;
  }
  // Another program may have loaded it while the person was answering: re-read
  // right before loading. A gap of milliseconds remains between this read and
  // the load; if another program loads the model inside it, the unload below
  // can end its copy early (it reloads on its next call).
  const now = await check.loaded(baseUrl, id);
  if (now === "failed") {
    io.write(INIT_PROMPTS.modelCheckPsUnread);
    return;
  }
  if (now != null) {
    io.write(INIT_PROMPTS.modelCheckLoadedElsewhere(model, now.window));
    return;
  }
  io.write(INIT_PROMPTS.modelCheckLoading(model));
  if (!(await check.load(baseUrl, id))) {
    io.write(INIT_PROMPTS.modelCheckLoadFailed(model));
    return;
  }
  let row: OllamaLoadedRow | null | "failed";
  try {
    row = await check.loaded(baseUrl, id);
  } finally {
    await check.unload(baseUrl, id);
  }
  if (row === "failed") {
    io.write(INIT_PROMPTS.modelCheckPsUnread);
    return;
  }
  reportLoadedModel(io, model, row, platform);
}

/** What /api/ps said about the chosen model, as one or two plain lines. */
function reportLoadedModel(
  io: InitIo,
  model: string,
  row: OllamaLoadedRow | null,
  platform: NodeJS.Platform,
): void {
  if (row == null || row.window == null) {
    io.write(INIT_PROMPTS.modelCheckWindowUnreported(model));
    return;
  }
  const small = row.window < HTTP_EXTRACT_MIN_WINDOW;
  if (small) io.write(INIT_PROMPTS.modelCheckWindowSmall(model, row.window, platform));
  const known = row.size != null && row.sizeVram != null;
  if (known && row.sizeVram === 0) {
    io.write(INIT_PROMPTS.modelCheckCpuOnly(model));
    return;
  }
  if (known && row.sizeVram! < row.size!) {
    const pct = Math.floor((row.sizeVram! / row.size!) * 100);
    io.write(INIT_PROMPTS.modelCheckSpilled(model, pct));
    return;
  }
  if (small) return;
  io.write(
    known && row.sizeVram === row.size
      ? INIT_PROMPTS.modelCheckWindowOk(model, row.window)
      : INIT_PROMPTS.modelCheckWindowOnly(model, row.window),
  );
}

