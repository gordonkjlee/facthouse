"""Tests for the npm release wait and the publish verify job. No network.

The publish verify job installs npm@latest, which is npm 12. `npm view --json`
is an array there. The previous jq filter kept only objects, so the URL was
empty and curl never ran.

0.60.0 (2026-12-16): the wait passed on a tarball 200 while `npm view` could
not resolve the version, and the smoke install's notarget was hidden by
`| tail -3`. The wait now needs npm view to resolve the exact version first,
and the smoke and issue steps are run here as bash bodies with stub commands.
"""

from __future__ import annotations

import os
import re
import stat
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = Path(__file__).resolve().parent / "wait_for_npm_tarball.sh"
WORKFLOW = ROOT / ".github" / "workflows" / "publish.yml"

NPM12_ARRAY = """[
  {
    "version": "0.32.0",
    "dist.tarball": "https://registry.npmjs.org/@facthouse/mcp/-/mcp-0.32.0.tgz"
  }
]
"""
NPM10_OBJECT = """{
  "version": "0.32.0",
  "dist.tarball": "https://registry.npmjs.org/@facthouse/mcp/-/mcp-0.32.0.tgz"
}
"""
# What npm 12 prints on stdout (exit 1) for a version the packument lacks.
# The version appears only inside longer strings, so it must not count.
NPM12_E404 = """{
  "error": {
    "code": "E404",
    "summary": "No match found for version 0.32.0",
    "detail": "The requested resource '@facthouse/mcp@0.32.0' could not be found."
  }
}
"""
TARBALL = "https://registry.npmjs.org/@facthouse/mcp/-/mcp-0.32.0.tgz"
# Distinct from the canonical registry path so a fallback cannot pass a test
# that claims the parsed dist.tarball was requested.
DISTINCT = "https://example.test/mcp-0.32.0.tgz"
NPM12_DISTINCT = NPM12_ARRAY.replace(TARBALL, DISTINCT)
NPM10_DISTINCT = NPM10_OBJECT.replace(TARBALL, DISTINCT)
# The filter that shipped in the verify step. An array is not an object, so
# this produces an empty string for npm 12 and the step logged HTTP 000.
OBJECT_ONLY_FILTER = (
    'if type == "object" then (.["dist.tarball"] // empty) else empty end'
)
# Short enough to keep failing tests quick, long enough that a clock tick
# between computing the deadline and the first loop check cannot leave zero
# attempts.
SHORT_WAIT = "2"


def source_call(function: str, args: list[str]) -> subprocess.CompletedProcess[str]:
    code = f'source "$SCRIPT"; {function} "$@"'
    return subprocess.run(
        ["bash", "-c", code, "bash", *args],
        check=False,
        text=True,
        capture_output=True,
        env={**os.environ, "SCRIPT": str(SCRIPT)},
        timeout=10,
    )


def jq_raw(program: str, payload: str) -> str:
    completed = subprocess.run(
        ["jq", "-r", program],
        check=False,
        text=True,
        capture_output=True,
        input=payload,
        timeout=10,
    )
    assert completed.returncode == 0, completed.stderr
    return completed.stdout.strip()


def write_exe(path: Path, body: str) -> None:
    path.write_text(body, encoding="utf-8", newline="\n")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def run_wait(
    tmp_path: Path,
    *,
    version: str = "0.32.0",
    max_wait: str = "1200",
    meta: str = "",
    meta_after: str | None = None,
    npm_exit_after: int = 0,
    stderr: str = "",
    npm_exit: int = 0,
    npm_delay: str = "",
    codes: str = "200",
    fake_sleep: bool = False,
    timeout: float = 10,
) -> tuple[subprocess.CompletedProcess[str], str, str, str]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    meta_file = tmp_path / "meta.json"
    meta_file.write_text(meta, encoding="utf-8")
    # From the second call on, npm prints meta_after instead (the registry
    # can resolve a version on one probe and not on the next).
    meta_after_file = tmp_path / "meta_after.json"
    if meta_after is not None:
        meta_after_file.write_text(meta_after, encoding="utf-8")
    npm_calls = tmp_path / "npm_calls.log"
    curl_log = tmp_path / "curl.log"
    sleep_log = tmp_path / "sleep.log"
    output = tmp_path / "github_output.txt"
    # The delay calls /bin/sleep by path: with fake_sleep the `sleep` on PATH
    # returns at once, and the unprobed case needs real time to pass.
    write_exe(
        bin_dir / "npm",
        """#!/bin/sh
if [ -n "${NPM_DELAY:-}" ]; then
  /bin/sleep "$NPM_DELAY"
fi
echo x >> "$NPM_CALLS"
n=$(wc -l < "$NPM_CALLS" | tr -d ' ')
if [ "$n" -gt 1 ] && [ -f "$NPM_META_AFTER_FILE" ]; then
  cat "$NPM_META_AFTER_FILE"
  exit "${NPM_EXIT_AFTER:-0}"
fi
cat "$NPM_META_FILE"
if [ -n "${NPM_STDERR:-}" ]; then
  printf '%s\\n' "$NPM_STDERR" >&2
fi
exit "${NPM_EXIT:-0}"
""",
    )
    write_exe(
        bin_dir / "curl",
        """#!/bin/sh
url=
for arg in "$@"; do
  url=$arg
done
printf '%s\\n' "$url" >> "$CURL_LOG"
n=$(wc -l < "$CURL_LOG" | tr -d ' ')
code=$(printf '%s' "$CURL_CODES" | cut -d, -f"$n")
if [ -z "$code" ]; then
  code=$(printf '%s' "$CURL_CODES" | awk -F, '{print $NF}')
fi
printf '%s' "$code"
""",
    )
    if fake_sleep:
        write_exe(
            bin_dir / "sleep",
            """#!/bin/sh
printf '%s\\n' "$1" >> "$SLEEP_LOG"
exit 0
""",
        )
    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:/usr/bin:/bin"
    env["NPM_META_FILE"] = str(meta_file)
    env["NPM_META_AFTER_FILE"] = str(meta_after_file)
    env["NPM_EXIT_AFTER"] = str(npm_exit_after)
    env["NPM_CALLS"] = str(npm_calls)
    env["NPM_STDERR"] = stderr
    env["NPM_EXIT"] = str(npm_exit)
    env["NPM_DELAY"] = npm_delay
    env["CURL_LOG"] = str(curl_log)
    env["CURL_CODES"] = codes
    env["SLEEP_LOG"] = str(sleep_log)
    env["GITHUB_OUTPUT"] = str(output)
    completed = subprocess.run(
        ["bash", str(SCRIPT), version, max_wait],
        check=False,
        text=True,
        capture_output=True,
        env=env,
        timeout=timeout,
    )
    curled = curl_log.read_text(encoding="utf-8") if curl_log.exists() else ""
    slept = sleep_log.read_text(encoding="utf-8") if sleep_log.exists() else ""
    recorded = output.read_text(encoding="utf-8") if output.exists() else ""
    return completed, curled, slept, recorded


# --- workflow text helpers (no PyYAML: pages.yml installs markdown+pytest) ---


def workflow_text() -> str:
    return WORKFLOW.read_text(encoding="utf-8")


def step_text(name: str) -> str:
    """The text of the one step whose `name:` is exactly `name`."""
    chunks = [
        chunk
        for chunk in workflow_text().split("\n      - ")
        if re.search(rf"(^|\n)\s*name: {re.escape(name)}\n", chunk)
    ]
    assert len(chunks) == 1, f"expected one step named {name!r}, found {len(chunks)}"
    return chunks[0]


def run_body(name: str) -> str:
    """The `run: |` block of a step, dedented, as bash would receive it."""
    lines = step_text(name).split("\n")
    start = next(i for i, line in enumerate(lines) if line.strip() == "run: |")
    body: list[str] = []
    for line in lines[start + 1 :]:
        if line.strip() and not line.startswith(" " * 10):
            break
        body.append(line[10:])
    return "\n".join(body).rstrip("\n") + "\n"


EXPRESSION = re.compile(r"\$\{\{\s*(.*?)\s*\}\}")


def render(body: str, values: dict[str, str]) -> str:
    """Replace every ${{ expr }} as Actions would; an unknown one fails the test."""

    def sub(match: re.Match[str]) -> str:
        expr = match.group(1)
        assert expr in values, f"test does not render ${{{{ {expr} }}}}"
        return values[expr]

    return EXPRESSION.sub(sub, body)


def run_bash_e(
    tmp_path: Path, script: str, bin_dir: Path, extra_env: dict[str, str]
) -> subprocess.CompletedProcess[str]:
    # GitHub's default shell for `run:` is `bash -e {0}`: no pipefail.
    script_file = tmp_path / "step.sh"
    script_file.write_text(script, encoding="utf-8", newline="\n")
    env = os.environ.copy()
    env["PATH"] = f"{bin_dir}:/usr/bin:/bin"
    env["TMPDIR"] = str(tmp_path)
    env.update(extra_env)
    return subprocess.run(
        ["bash", "-e", str(script_file)],
        check=False,
        text=True,
        capture_output=True,
        env=env,
        cwd=tmp_path,
        timeout=20,
    )


# --- wait script: parsing and budgets ---


def test_npm12_array_is_empty_under_the_old_filter():
    assert jq_raw(OBJECT_ONLY_FILTER, NPM12_ARRAY) == ""
    parsed = source_call("tarball_url_from_meta", ["0.32.0", NPM12_ARRAY])
    assert parsed.returncode == 0, parsed.stderr
    assert parsed.stdout.strip() == TARBALL


def test_npm10_object_still_parses():
    assert jq_raw(OBJECT_ONLY_FILTER, NPM10_OBJECT) == TARBALL
    parsed = source_call("tarball_url_from_meta", ["0.32.0", NPM10_OBJECT])
    assert parsed.returncode == 0, parsed.stderr
    assert parsed.stdout.strip() == TARBALL


def test_parser_picks_the_matching_version_and_nested_tarball():
    multi = """[
      {"version":"0.31.0","dist.tarball":"https://example.test/old.tgz"},
      {"version":"0.32.0","dist.tarball":"https://example.test/new.tgz"}
    ]"""
    parsed = source_call("tarball_url_from_meta", ["0.32.0", multi])
    assert parsed.stdout.strip() == "https://example.test/new.tgz"

    nested = '{"version":"0.32.0","dist":{"tarball":"https://example.test/nested.tgz"}}'
    parsed = source_call("tarball_url_from_meta", ["0.32.0", nested])
    assert parsed.stdout.strip() == "https://example.test/nested.tgz"


def test_parser_rejects_empty_invalid_and_non_https():
    for payload in ("", "not-json", "null", '{"version":"0.32.0"}', '"not-a-url"'):
        parsed = source_call("tarball_url_from_meta", ["0.32.0", payload])
        assert parsed.returncode == 0, parsed.stderr
        assert parsed.stdout.strip() == ""


def test_resolution_needs_the_exact_version_string():
    for payload in (NPM12_ARRAY, NPM10_OBJECT, '"0.32.0"'):
        assert source_call("meta_resolves_version", ["0.32.0", payload]).returncode == 0
    for payload in ("", "not-json", "null", NPM12_E404, '"0.31.0"', '"0.32.0-rc.1"'):
        assert source_call("meta_resolves_version", ["0.32.0", payload]).returncode != 0


def test_canonical_url_and_sleep_and_curl_budgets():
    canonical = source_call("canonical_tarball_url", ["0.32.0"])
    assert canonical.stdout.strip() == TARBALL
    assert source_call("poll_sleep_seconds", ["100"]).stdout.strip() == "30"
    assert source_call("poll_sleep_seconds", ["30"]).stdout.strip() == "30"
    assert source_call("poll_sleep_seconds", ["10"]).stdout.strip() == "10"
    assert source_call("poll_sleep_seconds", ["0"]).stdout.strip() == "0"
    assert source_call("curl_max_seconds", ["100"]).stdout.strip() == "20"
    assert source_call("curl_max_seconds", ["7"]).stdout.strip() == "7"
    assert source_call("curl_max_seconds", ["0"]).stdout.strip() == "0"


def test_sourcing_does_not_start_the_wait():
    completed = subprocess.run(
        ["bash", "-c", 'source "$SCRIPT"; echo sourced'],
        check=False,
        text=True,
        capture_output=True,
        env={**os.environ, "SCRIPT": str(SCRIPT)},
        timeout=5,
    )
    assert completed.returncode == 0, completed.stderr
    assert completed.stdout.strip() == "sourced"


# --- wait script: end to end with stub npm/curl/sleep ---


def test_npm12_array_is_the_url_curl_requests(tmp_path: Path):
    completed, curled, slept, recorded = run_wait(
        tmp_path, meta=NPM12_DISTINCT, max_wait="1200"
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert curled.strip() == DISTINCT
    assert slept == ""
    assert "resolved=true" in recorded
    assert "tarball is HTTP 200 after" in completed.stdout
    assert "HTTP 000" not in completed.stdout
    assert "fallback=canonical" not in completed.stdout


def test_npm10_object_is_the_url_curl_requests(tmp_path: Path):
    completed, curled, _, recorded = run_wait(tmp_path, meta=NPM10_DISTINCT)
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert curled.strip() == DISTINCT
    assert "resolved=true" in recorded


def test_unparsed_npm_view_falls_back_to_the_canonical_url(tmp_path: Path):
    # npm view resolved the version (it printed it) but no tarball URL could
    # be read from its output: curl the canonical path instead.
    completed, curled, _, _ = run_wait(tmp_path, meta='"0.32.0"', codes="200")
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert curled.strip() == TARBALL


def test_tarball_200_is_not_ready_while_npm_view_cannot_resolve(tmp_path: Path):
    # 0.60.0 (2026-12-16): the canonical tarball answered 200 after 304s while
    # `npm view` still printed nothing, the wait passed, and `npm install`
    # failed with notarget seconds later. Install resolves through the same
    # metadata npm view reads, so both must answer before the wait passes.
    completed, curled, _, recorded = run_wait(
        tmp_path,
        meta="",
        codes="200",
        fake_sleep=True,
        max_wait=SHORT_WAIT,
        timeout=15,
    )
    assert completed.returncode == 1, completed.stdout + completed.stderr
    assert curled == ""
    assert "resolved=false" in recorded
    assert "state=unresolved" in recorded
    assert "npm view does not resolve 0.32.0 yet" in completed.stdout


def test_npm_view_naming_another_version_is_not_ready(tmp_path: Path):
    completed, curled, _, recorded = run_wait(
        tmp_path,
        meta='"0.31.0"',
        codes="200",
        fake_sleep=True,
        max_wait=SHORT_WAIT,
        timeout=15,
    )
    assert completed.returncode == 1, completed.stdout + completed.stderr
    assert curled == ""
    assert "state=unresolved" in recorded


def test_npm12_e404_object_is_not_resolved_and_is_not_probed(tmp_path: Path):
    # npm 12 does not print nothing for a missing version: it prints an E404
    # object on stdout and exits 1. Any 200 from curl must not pass the wait.
    completed, curled, _, recorded = run_wait(
        tmp_path,
        meta=NPM12_E404,
        stderr="npm error code E404",
        npm_exit=1,
        codes="200",
        fake_sleep=True,
        max_wait=SHORT_WAIT,
        timeout=15,
    )
    assert completed.returncode == 1, completed.stdout + completed.stderr
    assert curled == ""
    assert "state=unresolved" in recorded
    assert "resolved=false" in recorded
    assert '"code": "E404"' in completed.stdout
    assert "npm error code E404" in completed.stdout


def test_retries_then_succeeds_without_waiting_out_the_budget(tmp_path: Path):
    completed, curled, slept, recorded = run_wait(
        tmp_path,
        meta=NPM12_DISTINCT,
        codes="404,200",
        fake_sleep=True,
        max_wait="1200",
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert curled.splitlines() == [DISTINCT, DISTINCT]
    assert slept.strip() == "30"
    assert "resolved=true" in recorded
    assert "HTTP 404" in completed.stdout


def test_final_attempt_unresolved_names_npm_view_and_shows_its_output(tmp_path: Path):
    completed, curled, _, recorded = run_wait(
        tmp_path,
        meta="",
        stderr="synthetic-registry-down",
        codes="200",
        fake_sleep=True,
        max_wait=SHORT_WAIT,
        timeout=15,
    )
    assert completed.returncode == 1
    assert curled == ""
    assert completed.stdout.count("npm view stderr on final attempt:") == 1
    assert "synthetic-registry-down" in completed.stdout
    assert "npm view stdout on final attempt:" in completed.stdout
    assert "(empty)" in completed.stdout
    assert "resolved=false" in recorded
    assert "state=unresolved" in recorded
    assert "waited=" in recorded
    assert (
        "::error::Release 0.32.0 is not resolvable from npm after" in completed.stdout
    )
    assert (
        "npm view does not resolve 0.32.0 yet, and npm install reads the same metadata."
        in completed.stdout
    )
    assert "tarball was not HTTP 200" not in completed.stdout


def test_final_attempt_tarball_404_keeps_the_tarball_error_text(tmp_path: Path):
    # Real sleep: one probe, then a sleep that reaches the deadline. A fake
    # sleep would spin, and the last spin could run out of time before its
    # probe and correctly report unprobed instead.
    completed, curled, _, recorded = run_wait(
        tmp_path,
        meta=NPM12_ARRAY,
        stderr="synthetic-warning",
        codes="404",
        max_wait=SHORT_WAIT,
        timeout=15,
    )
    assert completed.returncode == 1
    assert curled.strip().splitlines()[0] == TARBALL
    assert "HTTP 000" not in completed.stdout
    assert "HTTP 404" in completed.stdout
    assert "synthetic-warning" in completed.stdout
    assert "resolved=false" in recorded
    assert "state=tarball" in recorded
    assert "waited=" in recorded
    assert (
        "::error::Release 0.32.0 tarball was not HTTP 200 after" in completed.stdout
    )
    assert "npm view can resolve while the tarball URL still 404s." in completed.stdout
    assert "not resolvable from npm" not in completed.stdout


def test_resolved_with_no_time_left_is_unprobed_not_a_tarball_claim(tmp_path: Path):
    # npm view resolves, but only after the budget is spent: the tarball was
    # never requested, so the failure must not say it was not HTTP 200.
    completed, curled, _, recorded = run_wait(
        tmp_path,
        meta=NPM12_ARRAY,
        npm_delay="3",
        codes="200",
        fake_sleep=True,
        max_wait=SHORT_WAIT,
        timeout=15,
    )
    assert completed.returncode == 1, completed.stdout + completed.stderr
    assert curled == ""
    assert "state=unprobed" in recorded
    assert "resolved=false" in recorded
    assert (
        "::error::Release 0.32.0 resolved on npm but its tarball was not checked "
        "before the 2s wait ran out." in completed.stdout
    )
    assert "tarball was not HTTP 200" not in completed.stdout
    assert "not resolvable" not in completed.stdout


def test_refuses_a_version_that_cannot_be_a_path_segment(tmp_path: Path):
    completed, curled, _, _ = run_wait(tmp_path, version="0.32.0/../other", timeout=5)
    assert completed.returncode == 2
    assert curled == ""
    assert "Refusing tarball URL" in completed.stderr


# --- smoke step ---

SMOKE_STEP = "Install it clean and run it, as a user would"
ISSUE_STEP = "Open an issue if the release never landed"


def test_smoke_install_cannot_hide_its_failure():
    # `npm install ... | tail -3` took tail's exit status, so a notarget
    # install looked green and `npx facthouse` then asked the registry for an
    # unrelated package called `facthouse`.
    smoke = run_body(SMOKE_STEP)
    assert "set -o pipefail" in smoke
    assert "./node_modules/.bin/facthouse init ./data" in smoke
    commands = [line for line in smoke.splitlines() if not line.lstrip().startswith("#")]
    assert not any("npx" in line for line in commands)
    assert "id: smoke" in step_text(SMOKE_STEP)


def smoke_stubs(tmp_path: Path, *, install_ok: bool) -> Path:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    if install_ok:
        # The step cds into its own mktemp dir, so the installed bin can only
        # be put there by the install itself, as npm would.
        install = """  mkdir -p node_modules/.bin
  cat > node_modules/.bin/facthouse <<'BIN'
#!/bin/sh
mkdir -p "$2"
: > "$2/memory.db"
BIN
  chmod +x node_modules/.bin/facthouse
  echo "added 1 package"
  exit 0"""
    else:
        install = """  echo "npm error code ETARGET" >&2
  echo "npm error notarget No matching version found for @facthouse/mcp@0.32.0." >&2
  # Real npm 11/12 follows the error with advice and a log path; the step
  # must not cut the error line off (the issue body points to it).
  echo "npm error notarget In most cases you or one of your dependencies are requesting" >&2
  echo "npm error notarget a package version that doesn't exist." >&2
  echo "npm error A complete log of this run can be found in: /tmp/npm-debug.log" >&2
  exit 1"""
    write_exe(
        bin_dir / "npm",
        f"""#!/bin/sh
case "$1" in
init)
  echo '{{}}' > package.json
  exit 0
  ;;
install)
{install}
  ;;
esac
echo "unexpected npm $*" >&2
exit 99
""",
    )
    # Any registry lookup by npx would be the 0.60.0 failure mode.
    write_exe(bin_dir / "npx", "#!/bin/sh\necho 'npx must not run' >&2\nexit 98\n")
    return bin_dir


def run_smoke(tmp_path: Path, *, install_ok: bool):
    script = render(run_body(SMOKE_STEP), {"steps.expected.outputs.version": "0.32.0"})
    output = tmp_path / "github_output.txt"
    output.write_text("", encoding="utf-8")
    completed = run_bash_e(
        tmp_path,
        script,
        smoke_stubs(tmp_path, install_ok=install_ok),
        {"GITHUB_OUTPUT": str(output)},
    )
    return completed, output.read_text(encoding="utf-8")


def test_smoke_install_failure_fails_the_step_and_says_so(tmp_path: Path):
    completed, recorded = run_smoke(tmp_path, install_ok=False)
    assert completed.returncode == 1, completed.stdout + completed.stderr
    assert "No matching version found for @facthouse/mcp@0.32.0" in completed.stdout
    assert (
        "::error::@facthouse/mcp@0.32.0 did not install from npm "
        "(see the npm error above)." in completed.stdout
    )
    assert "failed=install" in recorded
    assert "npx must not run" not in completed.stderr


def test_smoke_install_success_runs_the_installed_bin(tmp_path: Path):
    completed, recorded = run_smoke(tmp_path, install_ok=True)
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert "Smoke test passed" in completed.stdout
    assert "failed=install" not in recorded


# --- issue step ---


def test_every_issue_title_matches_the_dedup_regex():
    body = run_body(ISSUE_STEP)
    titles = re.findall(r'TITLE="([^"]*)"', body)
    assert len(titles) == 4, titles
    (pattern,) = re.findall(r'test\("([^"]*)"\)', body)
    for title in titles:
        assert re.search(pattern, title), (title, pattern)


def test_issue_step_has_an_install_branch_without_registry_claims():
    body = run_body(ISSUE_STEP)
    assert "steps.smoke.outputs.failed" in body
    assert "steps.resolve.outputs.state" in body
    title = 'TITLE="Release ${TAG} failed to install from npm"'
    assert title in body
    install_body = body.split(title, 1)[1].split("TITLE=", 1)[0]
    assert "not a processing delay" not in install_body
    assert "on the registry" not in install_body


def issue_values(**overrides: str) -> dict[str, str]:
    values = {
        "steps.expected.outputs.tag": "v0.32.0",
        "steps.expected.outputs.version": "0.32.0",
        "github.server_url": "https://github.example",
        "github.repository": "owner/repo",
        "github.run_id": "123",
        "steps.resolve.outcome": "failure",
        "needs.publish.result": "success",
        "needs.publish.outputs.accepted": "true",
        "needs.publish.outputs.processing": "false",
        "steps.resolve.outputs.waited": "1200",
        "steps.resolve.outputs.max_wait": "1200",
        "steps.resolve.outputs.state": "",
        "steps.smoke.outputs.failed": "",
    }
    values.update(overrides)
    return values


def run_issue(tmp_path: Path, values: dict[str, str]) -> tuple[str, str]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    title_file = tmp_path / "title.txt"
    body_copy = tmp_path / "body.md"
    # `gh issue list` finds nothing (no dedup hit); `gh issue create` records
    # its title and body instead of filing anything.
    write_exe(
        bin_dir / "gh",
        """#!/bin/sh
if [ "$1 $2" = "issue list" ]; then
  exit 0
fi
if [ "$1 $2" = "issue create" ]; then
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --title) printf '%s' "$2" > "$TITLE_FILE"; shift ;;
      --body-file) cp "$2" "$BODY_COPY"; shift ;;
    esac
    shift
  done
  exit 0
fi
echo "unexpected gh $*" >&2
exit 99
""",
    )
    runner_temp = tmp_path / "runner_temp"
    runner_temp.mkdir()
    completed = run_bash_e(
        tmp_path,
        render(run_body(ISSUE_STEP), values),
        bin_dir,
        {
            "RUNNER_TEMP": str(runner_temp),
            "TITLE_FILE": str(title_file),
            "BODY_COPY": str(body_copy),
        },
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    return title_file.read_text(encoding="utf-8"), body_copy.read_text(encoding="utf-8")


def test_issue_for_an_unresolved_wait_says_not_installable(tmp_path: Path):
    title, body = run_issue(
        tmp_path, issue_values(**{"steps.resolve.outputs.state": "unresolved"})
    )
    assert title == "Release v0.32.0 did not become installable from npm"
    assert (
        "@facthouse/mcp@0.32.0 was not installable from npm (npm view resolving it "
        "and its tarball returning HTTP 200) after waiting **1200s** (budget 1200s)."
        in body
    )


def test_issue_for_an_unprobed_wait_does_not_claim_not_installable(tmp_path: Path):
    title, body = run_issue(
        tmp_path, issue_values(**{"steps.resolve.outputs.state": "unprobed"})
    )
    assert title == "Release v0.32.0 could not be checked on npm in time"
    assert (
        "@facthouse/mcp@0.32.0 resolved on npm, but its tarball was not checked "
        "before the 1200s wait ran out." in body
    )
    assert "not installable" not in body


def test_issue_for_a_failed_install_makes_no_registry_claim(tmp_path: Path):
    title, body = run_issue(
        tmp_path,
        issue_values(
            **{
                "steps.resolve.outcome": "success",
                "steps.smoke.outputs.failed": "install",
            }
        ),
    )
    assert title == "Release v0.32.0 failed to install from npm"
    assert "npm install @facthouse/mcp@0.32.0 failed" in body
    assert "on the registry" not in body
    assert "not a processing delay" not in body


def test_issue_for_a_broken_package_keeps_the_smoke_text(tmp_path: Path):
    title, body = run_issue(
        tmp_path, issue_values(**{"steps.resolve.outcome": "success"})
    )
    assert title == "Release v0.32.0 is on npm but failed the install smoke test"
    assert "did not produce a database" in body


def test_workflow_keeps_deadline_and_issue_wording():
    text = workflow_text()
    assert 'if [ "$ACCEPTED" = "true" ] || [ "$PROCESSING" = "true" ]; then' in text
    assert "MAX_WAIT=1200" in text
    assert "MAX_WAIT=180" in text
    assert "wait_for_npm_tarball.sh" in text
    assert OBJECT_ONLY_FILTER not in text
    assert (
        "The GitHub release **${TAG}** exists, but @facthouse/mcp@${VERSION} was not "
        "installable from npm (npm view resolving it and its tarball returning HTTP "
        "200) after waiting **${WAITED:-?}s** (budget ${MAX_WAIT:-?}s)."
    ) in text
    assert "Publish job result: ${PUBLISH_RESULT}. This run accepted a publish: ${ACCEPTED:-false}. Dist-tag showed an in-flight version: ${PROCESSING:-false}." in text
    assert "2. Is npm view @facthouse/mcp@${VERSION} version empty *now*?" in text


E404 = '{"error":{"code":"E404","summary":"No match found for version 0.32.0"}}'


def test_final_state_is_the_last_attempt_when_npm_view_stops_resolving(tmp_path: Path):
    # npm view resolves on the first probe (tarball 404), then the registry
    # serves a copy without the version: the release is not resolvable, and
    # the issue must not blame the tarball.
    completed, _, _, recorded = run_wait(
        tmp_path,
        meta='"0.32.0"',
        meta_after=E404,
        npm_exit_after=1,
        codes="404",
        fake_sleep=True,
        max_wait="2",
        timeout=15,
    )
    assert completed.returncode == 1, completed.stdout + completed.stderr
    assert "state=unresolved" in recorded
    assert "state=tarball" not in recorded
    assert "not resolvable from npm" in completed.stdout


def test_every_step_the_workflow_reads_has_that_id():
    # The issue step reads steps.resolve / steps.smoke outputs; a lost `id:`
    # renders them empty on GitHub and every failure gets the wrong issue.
    text = WORKFLOW.read_text(encoding="utf-8")
    read = set(re.findall(r"steps\.([a-z_]+)\.(?:outputs|outcome|conclusion)", text))
    ids = set(re.findall(r"^\s+id:\s*([a-z_]+)\s*$", text, re.M))
    assert read, "no step references found"
    assert read <= ids, f"read but never defined: {sorted(read - ids)}"
