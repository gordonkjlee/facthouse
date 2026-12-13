/**
 * Local-model check for the settings walk (init More and `facthouse settings`):
 * what an Ollama host says each listed model is, the measured recommendation,
 * and — on an explicit yes — the context the chosen model gets. Kept out of
 * init-wizard.ts, which names no engine config.
 */

import { HTTP_EXTRACT_MIN_WINDOW, RECOMMENDED_LOCAL_MODEL } from "../types/config.js";
import { isEmbedOnlyModel, ollamaModelKey } from "../intelligence/http.js";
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
    // Unknown: the host did not say, so keep today's list rule; never a capability guess.
    return kind === "unknown" ? !isEmbedOnlyModel(id) : kind !== "embedding";
  });
  const unknown = chat.filter((id) => kinds.get(id) === "unknown");
  if (unknown.length > 0) io.write(INIT_PROMPTS.modelCheckUnknown(version, unknown));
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
 * After the local-model question, on an Ollama host only: repeat a vision or
 * thinking warning for the chosen model, say how to install it when it is not
 * there, and — only on an explicit yes, because it loads the model on the
 * person's GPU — load it and read the context it gets and whether it fits on
 * the GPU (GET /api/ps), naming the fix. Never changes the host.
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
  const kind = survey.kinds.get(id);
  if (kind === "vision" || kind === "thinking") {
    io.write(INIT_PROMPTS.modelCheckChosen(model, kind));
  }
  for (;;) {
    const yn = yesNo(await io.question(INIT_PROMPTS.modelCheckLoad(model)), "no");
    if (yn === "retry") continue;
    if (yn === "no") return;
    break;
  }
  const row = (await check.load(baseUrl, id)) ? await check.loaded(baseUrl, id) : null;
  if (!row || row.window == null) {
    io.write(INIT_PROMPTS.modelCheckNoWindow(model));
    return;
  }
  const small = row.window < HTTP_EXTRACT_MIN_WINDOW;
  const spilled = row.size != null && row.sizeVram != null && row.sizeVram < row.size;
  if (small) io.write(INIT_PROMPTS.modelCheckWindowSmall(model, row.window, platform));
  if (spilled) {
    const pct = Math.floor(((row.sizeVram ?? 0) / (row.size ?? 1)) * 100);
    io.write(INIT_PROMPTS.modelCheckSpilled(model, pct));
  }
  if (!small && !spilled) io.write(INIT_PROMPTS.modelCheckWindowOk(model, row.window));
}

