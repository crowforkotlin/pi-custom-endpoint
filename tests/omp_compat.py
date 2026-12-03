"""Check OMP extension loading on Linux x86_64: python3 -I tests/omp_compat.py."""

import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile


RELEASES = {
    "19.1.0": "be2b45c437b623e15c29b1f8c98aacb842f92118196454b5e9eed884359e9a01",
    "19.4.1": "475506912c5973958ceafb8ccfb1a52ef0208a46eb37daf74b726d7faad0a9cc",
}


def stage_plugin(root, npm):
    repo = Path(__file__).resolve().parents[1]
    plugin = root / "plugin"
    plugin.mkdir()
    npm_home = root / "npm-home"
    npm_home.mkdir()
    manifest = json.loads((repo / "package.json").read_text())
    (plugin / "package.json").write_text(json.dumps({"dependencies": manifest["dependencies"]}))
    env = {"PATH": os.environ["PATH"], "HOME": str(npm_home),
           "npm_config_cache": str(npm_home / "cache"),
           "npm_config_userconfig": str(npm_home / "user.npmrc"),
           "npm_config_globalconfig": str(npm_home / "global.npmrc")}
    subprocess.run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock",
                    "--registry=https://registry.npmjs.org"], cwd=plugin, env=env, check=True, timeout=120)
    for filename in manifest["files"]:
        target = plugin / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(repo / filename, target)
    return plugin / "index.ts"


def check_release(root, curl, bwrap, extension, version, expected_sha256):
    binary = root / f"omp-{version}"
    print(f"Downloading OMP {version}…", flush=True)
    subprocess.run([curl, "-qfsSL", "--retry", "2", "--output", binary,
                    f"https://github.com/can1357/oh-my-pi/releases/download/v{version}/omp-linux-x64"],
                   check=True, timeout=240)
    with binary.open("rb") as release:
        digest = hashlib.sha256()
        for chunk in iter(lambda: release.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected_sha256:
        raise RuntimeError(f"OMP {version}: unexpected SHA-256")
    binary.chmod(0o700)

    home = root / f"home-{version}"
    agent = home / ".omp" / "agent"
    agent.mkdir(parents=True)
    # RPC mode requires a selected model, but command discovery never sends a model request.
    (agent / "models.yml").write_text("""providers:
  load-test:
    baseUrl: http://127.0.0.1:1/v1
    api: openai-completions
    apiKey: dummy
    models:
      - id: offline
""")
    result = subprocess.run(
        [bwrap, "--unshare-net", "--die-with-parent", "--ro-bind", "/", "/",
         "--tmpfs", "/home", "--tmpfs", "/run", "--tmpfs", "/tmp", "--dev", "/dev", "--proc", "/proc",
         "--ro-bind", root, root, "--bind", home, home, "--chdir", home,
         "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", home,
         "--setenv", "PI_CODING_AGENT_DIR", agent, "--", binary,
         "--mode", "rpc", "--no-session", "--no-extensions", "-e", extension, "--model", "load-test/offline"],
        input='{"type":"get_available_commands","id":"check-load"}\n',
        text=True, capture_output=True, timeout=30,
    )
    if result.returncode == 0:
        for line in result.stdout.splitlines():
            try:
                frame = json.loads(line)
            except json.JSONDecodeError:
                continue
            if frame.get("id") != "check-load" or not frame.get("success"):
                continue
            registered = {command.get("name") for command in frame["data"]["commands"]
                          if command.get("source") == "extension"}
            missing = {"endpoint-custom", "endpoint-custom-web"} - registered
            if not missing:
                print(f"PASS OMP {version}: /endpoint-custom and /endpoint-custom-web registered", flush=True)
                return
            raise RuntimeError(f"FAIL OMP {version}: missing extension commands: {', '.join(sorted(missing))}")
    detail = result.stderr.strip() or f"OMP exited with code {result.returncode}"
    raise RuntimeError(f"FAIL OMP {version}: could not list extension commands\n{detail}")


def main():
    if len(sys.argv) != 1 or platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit(__doc__)
    npm, curl, bwrap = (shutil.which(tool) for tool in ("npm", "curl", "bwrap"))
    if not all((npm, curl, bwrap)):
        raise SystemExit("Install npm, curl and Bubblewrap (bwrap) before running this test.")
    with tempfile.TemporaryDirectory(prefix="omp-load-test-", dir="/tmp") as directory:
        root = Path(directory)
        extension = stage_plugin(root, npm)
        for version, checksum in RELEASES.items():
            check_release(root, curl, bwrap, extension, version, checksum)


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.SubprocessError) as error:
        raise SystemExit(str(error)) from None
