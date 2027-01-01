import * as fs from "node:fs";
import * as crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { spawn, spawnSync } from "node:child_process";
import { PROTOCOL, RemoteError } from "./constants";
import { confirmedRoomKey, roomRequiresSealing } from "./room-commands";
import { decryptTextCt, encryptTextCt } from "./crypto";
import { log } from "./diag";

export interface ActiveShellState {
  id: string;
  roomId: string;
  shell: string;
  cwd: string;
  pty: boolean;
  detachedGroup: boolean;
  encrypted: boolean;
  cols: number;
  rows: number;
  proc: any;
  buffer: string;
  outputSeq: number;
  inputStreams: Map<string, number>;
  writing: boolean;
  closed: boolean;
  coalesceText: string;
  coalesceTimer: any;
  flush: () => void;
}

export const SHELL_BUFFER_MAX = 64 * 1024;
export const SHELL_INPUT_MAX_CHARS = PROTOCOL.limits.shellInputChars;

export const PY_PTY_SCRIPT = [
  "import os, sys, pty, fcntl, termios, struct, select, signal, time, subprocess",
  "cols = max(10, min(500, int(sys.argv[1])))",
  "rows = max(4, min(200, int(sys.argv[2])))",
  "shell = sys.argv[3]",
  "args = sys.argv[4:]",
  "master, slave = pty.openpty()",
  'fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))',
  "pid = os.fork()",
  "if pid == 0:",
  "    try:",
  "        os.close(master)",
  "        try:",
  "            os.close(3)",
  "        except OSError:",
  "            pass",
  "        os.setsid()",
  "        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)",
  "        os.dup2(slave, 0)",
  "        os.dup2(slave, 1)",
  "        os.dup2(slave, 2)",
  "        if slave > 2:",
  "            os.close(slave)",
  "        os.execvp(shell, [shell] + args)",
  "    except Exception:",
  "        os._exit(127)",
  "os.close(slave)",
  "try:",
  "    fl = fcntl.fcntl(master, fcntl.F_GETFL)",
  "    fcntl.fcntl(master, fcntl.F_SETFL, fl | os.O_NONBLOCK)",
  "except OSError:",
  "    pass",
  "stop_requested = False",
  "def on_term(signum, frame):",
  "    global stop_requested",
  "    stop_requested = True",
  "signal.signal(signal.SIGTERM, on_term)",
  "signal.signal(signal.SIGHUP, on_term)",
  "ctl_open = True",
  "try:",
  "    os.fstat(3)",
  "except OSError:",
  "    ctl_open = False",
  "stdin_open = True",
  'ctl_buf = b""',
  "master_out_buf = bytearray()",
  "MAX_MASTER_OUT = 65536",
  "def write_all(fd, data):",
  "    view = memoryview(data)",
  "    while len(view) > 0:",
  "        try:",
  "            n = os.write(fd, view)",
  "            if n <= 0:",
  "                break",
  "            view = view[n:]",
  "        except InterruptedError:",
  "            continue",
  "        except OSError:",
  "            break",
  "def drain_master_out():",
  "    while master_out_buf:",
  "        try:",
  "            n = os.write(master, master_out_buf)",
  "            if n <= 0:",
  "                break",
  "            del master_out_buf[:n]",
  "        except BlockingIOError:",
  "            break",
  "        except InterruptedError:",
  "            continue",
  "        except OSError:",
  "            return False",
  "    return True",
  "def apply_resize(line):",
  "    parts = line.strip().split()",
  "    if len(parts) == 2:",
  "        try:",
  "            c = max(10, min(500, int(parts[0])))",
  "            r = max(4, min(200, int(parts[1])))",
  '            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))',
  "            os.killpg(pid, signal.SIGWINCH)",
  "        except Exception:",
  "            pass",
  "while not stop_requested:",
  "    watch = [master]",
  "    if stdin_open and len(master_out_buf) < MAX_MASTER_OUT:",
  "        watch.append(0)",
  "    if ctl_open:",
  "        watch.append(3)",
  "    wlist = [master] if master_out_buf else []",
  "    try:",
  "        rlist, ready_w, _ = select.select(watch, wlist, [], 0.25)",
  "    except InterruptedError:",
  "        continue",
  "    if stop_requested:",
  "        break",
  "    if master in rlist:",
  "        try:",
  "            data = os.read(master, 8192)",
  "        except BlockingIOError:",
  "            data = None",
  "        except OSError:",
  "            break",
  "        if data is not None:",
  "            if not data:",
  "                break",
  "            write_all(1, data)",
  "    if master in ready_w:",
  "        if not drain_master_out():",
  "            break",
  "    if 0 in rlist:",
  "        try:",
  "            data = os.read(0, 4096)",
  "        except OSError:",
  '            data = b""',
  "        if not data:",
  "            stdin_open = False",
  "            break",
  "        master_out_buf.extend(data)",
  "        if not drain_master_out():",
  "            break",
  "    if ctl_open and 3 in rlist:",
  "        try:",
  "            data = os.read(3, 1024)",
  "        except OSError:",
  '            data = b""',
  "        if not data:",
  "            ctl_open = False",
  "        else:",
  "            ctl_buf += data",
  '            while b"\\n" in ctl_buf:',
  '                line, ctl_buf = ctl_buf.split(b"\\n", 1)',
  '                apply_resize(line.decode("ascii", "ignore"))',
  "def collect_tree(root_pid):",
  "    pids = set()",
  "    pgids = {root_pid}",
  "    try:",
  "        fg = os.tcgetpgrp(master)",
  "        if fg > 0:",
  "            pgids.add(fg)",
  "    except OSError:",
  "        pass",
  "    try:",
  '        out = subprocess.check_output(["ps", "-ax", "-o", "pid=,ppid=,pgid="], stderr=subprocess.DEVNULL, timeout=1).decode("ascii", "ignore")',
  "        children = {}",
  "        pgid_of = {}",
  "        for raw in out.splitlines():",
  "            parts = raw.split()",
  "            if len(parts) != 3:",
  "                continue",
  "            try:",
  "                p, pp, pg = int(parts[0]), int(parts[1]), int(parts[2])",
  "            except ValueError:",
  "                continue",
  "            children.setdefault(pp, []).append(p)",
  "            pgid_of[p] = pg",
  "        stack = [root_pid]",
  "        seen = {root_pid}",
  "        while stack:",
  "            cur = stack.pop()",
  "            for ch in children.get(cur, ()):",
  "                if ch not in seen:",
  "                    seen.add(ch)",
  "                    pids.add(ch)",
  "                    pg = pgid_of.get(ch)",
  "                    if pg and pg > 0:",
  "                        pgids.add(pg)",
  "                    stack.append(ch)",
  "    except Exception:",
  "        pass",
  "    return pids, pgids",
  "tracked_pids = set()",
  "tracked_pgids = {pid}",
  "def kill_tree(sig):",
  "    for pg in list(tracked_pgids):",
  "        try:",
  "            os.killpg(pg, sig)",
  "        except OSError:",
  "            pass",
  "    for p in list(tracked_pids):",
  "        try:",
  "            os.kill(p, sig)",
  "        except OSError:",
  "            pass",
  "if stop_requested or not stdin_open:",
  "    tracked_pids, tracked_pgids = collect_tree(pid)",
  "try:",
  "    os.close(master)",
  "except OSError:",
  "    pass",
  "if stop_requested or not stdin_open:",
  "    kill_tree(signal.SIGHUP)",
  "    kill_tree(signal.SIGTERM)",
  "exit_code = 0",
  "deadline = time.monotonic() + 1.0",
  "while True:",
  "    try:",
  "        wpid, status = os.waitpid(pid, os.WNOHANG)",
  "    except ChildProcessError:",
  "        break",
  "    if wpid == pid:",
  "        if os.WIFEXITED(status):",
  "            exit_code = os.WEXITSTATUS(status)",
  "        elif os.WIFSIGNALED(status):",
  "            exit_code = 128 + os.WTERMSIG(status)",
  "        break",
  "    if time.monotonic() >= deadline:",
  "        kill_tree(signal.SIGKILL)",
  "        try:",
  "            _, status = os.waitpid(pid, 0)",
  "            if os.WIFEXITED(status):",
  "                exit_code = os.WEXITSTATUS(status)",
  "            elif os.WIFSIGNALED(status):",
  "                exit_code = 128 + os.WTERMSIG(status)",
  "        except ChildProcessError:",
  "            pass",
  "        break",
  "    time.sleep(0.02)",
  "if stop_requested or not stdin_open:",
  "    kill_tree(signal.SIGKILL)",
  "sys.exit(exit_code)",
].join("\n");

export function resolveInteractiveShell(platform: string = process.platform, env: Record<string, any> = process.env): string {
  if (platform === "win32") return "powershell.exe";
  const candidates = [
    env.SHELL ? String(env.SHELL).trim() : "",
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "/bin/sh";
}

export function buildShellEnv(sourceEnv: Record<string, any> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (
      k === "PI_REMOTE_TOKEN" ||
      k === "PI_REMOTE_DEVICE_TOKEN" ||
      k === "PI_REMOTE_VIEWER_TOKEN" ||
      k === "PI_REMOTE_ADMIN_TOKEN" ||
      k === "PI_REMOTE_LOCAL_TOKEN" ||
      k === "PI_REMOTE_PI_ENV_FILE" ||
      k === "PI_REMOTE_DEVICE_KEY_FILE" ||
      k === "PI_REMOTE_NOTIFY_WEBHOOK_URL"
    ) {
      continue;
    }
    env[k] = String(v);
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "Pi-Remote";
  if (!env.LANG) env.LANG = "en_US.UTF-8";
  return env;
}

export function clampShellSize(raw: any, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** ================= Interactive Shell (PTY + E2EE enc:1) ================= */
export function bridgeHasPythonPty(bridge: any): boolean {
  if (bridge.platform === "win32") return false;
  if (bridge._pyPtyAvailable !== null) return bridge._pyPtyAvailable;
  try {
    const r = spawnSync("python3", ["-c", "import pty, termios, fcntl, select, struct"], {
      stdio: "ignore",
      timeout: 2000,
      windowsHide: true,
    });
    bridge._pyPtyAvailable = r.status === 0;
  } catch {
    bridge._pyPtyAvailable = false;
  }
  return bridge._pyPtyAvailable;
}

export function bridgeResolveInteractiveShell(bridge: any): string {
  return resolveInteractiveShell(bridge.platform, process.env);
}

export function bridgeBuildShellEnv(_bridge: any): Record<string, string> {
  return buildShellEnv(process.env);
}

export function bridgeClampShellSize(_bridge: any, raw: any, min: number, max: number, fallback: number): number {
  return clampShellSize(raw, min, max, fallback);
}

export function bridgeResizeShellProc(_bridge: any, shellState: ActiveShellState, cols: number, rows: number) {
  shellState.cols = cols;
  shellState.rows = rows;
  if (!shellState.pty || shellState.closed) return;
  try {
    const ctl = shellState.proc && shellState.proc.stdio && shellState.proc.stdio[3];
    if (ctl && !ctl.destroyed && ctl.writable) ctl.write(`${cols} ${rows}\n`);
  } catch {}
}

export function bridgeCloseActiveShell(bridge: any, reason = "closed") {
  const s = bridge.activeShell;
  if (!s) return;
  bridge.activeShell = null;
  s.closed = true;
  if (s.coalesceTimer) {
    clearTimeout(s.coalesceTimer);
    s.coalesceTimer = null;
  }
  s.coalesceText = "";
  try {
    const ctl = s.proc && s.proc.stdio && s.proc.stdio[3];
    if (ctl && !ctl.destroyed) ctl.end();
  } catch {}
  try {
    if (s.proc && s.proc.stdin && !s.proc.stdin.destroyed) s.proc.stdin.end();
  } catch {}
  const killProc = (sig: NodeJS.Signals) => {
    if (!s.proc) return;
    if (bridge.platform === "win32" && Number.isInteger(s.proc.pid) && s.proc.pid > 0) {
      try {
        spawnSync("taskkill", ["/PID", String(s.proc.pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 5000,
          windowsHide: true,
        });
      } catch {}
    }
    if (s.detachedGroup && Number.isInteger(s.proc.pid) && s.proc.pid > 0) {
      try {
        process.kill(-s.proc.pid, sig);
        return;
      } catch {}
    }
    try {
      if (typeof s.proc.kill === "function") s.proc.kill(sig);
    } catch {}
  };
  try {
    killProc("SIGTERM");
    const killer = setTimeout(() => {
      killProc("SIGKILL");
    }, 1500);
    if (typeof killer.unref === "function") killer.unref();
    if (s.proc && typeof s.proc.once === "function") {
      s.proc.once("close", () => clearTimeout(killer));
    }
  } catch {}
  log("Closing interactive shell:", s.id, reason);
}

/** A reused terminal can be open in several windows. Each open gets
 *  its own sequence. Never carry input to another shell or replay a
 *  chunk after an ambiguous disconnect. Old handles fail closed. */
function openShellStream(state: ActiveShellState, key: Buffer | null, reused: boolean) {
  const inputId = crypto.randomBytes(16).toString("hex");
  while (state.inputStreams.size >= 32) {
    const oldest = state.inputStreams.keys().next().value;
    if (!oldest) break;
    state.inputStreams.delete(oldest);
  }
  state.inputStreams.set(inputId, 1);
  const { id: shellId, outputSeq: seq } = state;
  const result = {
    shellId, inputId, seq, pty: state.pty, shell: state.shell, cwd: state.cwd, cols: state.cols, rows: state.rows, reused,
  };
  return key ? {
    ...result, enc: 1, buffer: "",
    bufferEnc: encryptTextCt(key, JSON.stringify({ type: "shell.buffer", room: state.roomId, shellId, inputId, seq, data: state.buffer })),
  } : { ...result, buffer: state.buffer };
}

function currentShellKey(bridge: any, roomId: string): Buffer | null {
  try { return confirmedRoomKey(bridge, roomId); } catch { return null; }
}

export function bridgeCmdShellOpen(bridge: any, args: any) {
  if (!bridge.roomId) throw new RemoteError("not_ready", "No active session room");
  // Interactive PTY shell is enabled by default for convenience; disable with PI_REMOTE_ALLOW_SHELL=0/false/off/no or PI_REMOTE_DISABLE_SHELL=1
  const allowShellRaw = String(process.env.PI_REMOTE_ALLOW_SHELL || "").trim();
  if (process.env.PI_REMOTE_DISABLE_SHELL === "1" || /^(0|false|off|no)$/i.test(allowShellRaw)) {
    throw new RemoteError("unsupported", "Interactive shell is disabled on this host (remove PI_REMOTE_ALLOW_SHELL=0 / PI_REMOTE_DISABLE_SHELL=1 and restart pi)");
  }
  const roomEncrypted = roomRequiresSealing(bridge, bridge.roomId);
  const key = roomEncrypted ? currentShellKey(bridge, bridge.roomId) : null;
  if (roomEncrypted && (!key || args?.enc !== 1)) {
    throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
  }
  if (!roomEncrypted && args?.enc !== undefined) throw new RemoteError("crypto_required");
  const cols = bridge.clampShellSize(args?.cols, 10, 500, 80);
  const rows = bridge.clampShellSize(args?.rows, 4, 200, 24);
  const reset = !!args?.reset;
  const existing = bridge.activeShell;
  if (!reset && existing && !existing.closed && existing.roomId === bridge.roomId && !!existing.encrypted === roomEncrypted) {
    existing.flush();
    if (existing.cols !== cols || existing.rows !== rows) bridge.resizeShellProc(existing, cols, rows);
    return openShellStream(existing, key, true);
  }
  bridge.closeActiveShell(reset ? "reset" : "replaced");

  const shell = bridge.resolveInteractiveShell();
  const cwd = (bridge.cwd && fs.existsSync(bridge.cwd) ? bridge.cwd : process.cwd());
  const env = bridge.buildShellEnv();
  const ptySupported = bridge.hasPythonPty();
  const detachedGroup = !ptySupported && bridge.platform !== "win32";
  const shellId = `sh_${crypto.randomBytes(6).toString("hex")}`;

  let proc: any;
  if (ptySupported) {
    proc = spawn("python3", ["-u", "-c", PY_PTY_SCRIPT, String(cols), String(rows), shell, "-i"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
  } else if (bridge.platform === "win32") {
    proc = spawn(shell, ["-NoLogo"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } else {
    proc = spawn(shell, ["-i"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  }

  const state: ActiveShellState = {
    id: shellId,
    roomId: bridge.roomId,
    shell,
    cwd,
    pty: ptySupported,
    detachedGroup,
    encrypted: roomEncrypted,
    cols,
    rows,
    proc,
    buffer: "",
    outputSeq: 0,
    inputStreams: new Map(),
    writing: false,
    closed: false,
    coalesceText: "",
    coalesceTimer: null,
    flush: () => {},
  };
  bridge.activeShell = state;

  const flush = () => {
    if (state.coalesceTimer) {
      clearTimeout(state.coalesceTimer);
      state.coalesceTimer = null;
    }
    if (!state.coalesceText) return;
    const chunk = state.coalesceText;
    state.coalesceText = "";
    const curRoomEnc = bridge.isRoomEncrypted(state.roomId);
    if (state.encrypted || curRoomEnc) {
      if (!state.encrypted) {
        if (bridge.activeShell === state) bridge.closeActiveShell("room_encrypted");
        return;
      }
      const current = currentShellKey(bridge, state.roomId);
      if (!current) {
        // Room has no usable RCK (e.g. key_stale): never emit plaintext.
        return;
      }
      if (bridge.roomId === state.roomId && !bridge.closing) {
        state.outputSeq += 1;
        bridge.send(
          {
            type: "event",
            room: state.roomId,
            event: {
              type: "shell_output",
              shellId: state.id,
              seq: state.outputSeq,
              enc: 1,
              ct: encryptTextCt(current, JSON.stringify({
                type: "shell.output", room: state.roomId, shellId: state.id, seq: state.outputSeq, data: chunk,
              })),
            },
          },
          { essential: false },
        );
      }
      return;
    }
    if (bridge.roomId === state.roomId && !bridge.closing) {
      state.outputSeq += 1;
      bridge.send(
        { type: "event", room: state.roomId, event: { type: "shell_output", shellId: state.id, data: chunk, seq: state.outputSeq } },
        { essential: false },
      );
    }
  };
  state.flush = flush;
  const pushChunk = (text: string) => {
    if (!text || state.closed) return;
    if (!state.encrypted && bridge.isRoomEncrypted(state.roomId)) {
      if (bridge.activeShell === state) bridge.closeActiveShell("room_encrypted");
      return;
    }
    state.buffer += text;
    if (state.buffer.length > SHELL_BUFFER_MAX) {
      const start = state.buffer.length - SHELL_BUFFER_MAX;
      state.buffer = state.buffer.slice(start + (/[\uDC00-\uDFFF]/.test(state.buffer[start]) ? 1 : 0));
    }
    state.coalesceText += text;
    if (state.coalesceText.length >= 16384) flush();
    else if (!state.coalesceTimer) state.coalesceTimer = setTimeout(flush, 16);
  };

  const outDec = new StringDecoder("utf8");
  const errDec = new StringDecoder("utf8");
  proc.stdout?.on("data", (chunk: Buffer) => pushChunk(outDec.write(chunk)));
  proc.stderr?.on("data", (chunk: Buffer) => pushChunk(errDec.write(chunk)));
  const ctlPipe = proc.stdio && proc.stdio[3];
  if (ctlPipe && typeof ctlPipe.on === "function") ctlPipe.on("error", () => {});
  proc.stdin?.on("error", () => {});

  let finalized = false;
  const finalize = (code: number | null, signal: string | null) => {
    if (finalized) return;
    finalized = true;
    const curRoomEnc = bridge.isRoomEncrypted(state.roomId);
    if (!curRoomEnc || (state.encrypted && !!bridge.encEntry(state.roomId))) {
      pushChunk(outDec.end());
      pushChunk(errDec.end());
      flush();
    } else {
      if (state.coalesceTimer) {
        clearTimeout(state.coalesceTimer);
        state.coalesceTimer = null;
      }
      state.coalesceText = "";
    }
    const wasActive = bridge.activeShell === state;
    state.closed = true;
    if (wasActive) bridge.activeShell = null;
    if (bridge.roomId === state.roomId && !bridge.closing) {
      bridge.send(
        { type: "event", room: state.roomId, event: { type: "shell_exit", shellId: state.id, code, signal } },
        { essential: true },
      );
    }
  };
  proc.on("close", (code: number | null, signal: string | null) => finalize(typeof code === "number" ? code : null, signal || null));
  proc.on("error", (err: any) => {
    pushChunk(`\r\n[shell error: ${err?.message || err}]\r\n`);
    finalize(-1, null);
  });

  return openShellStream(state, key, false);
}

export function bridgeCmdShellInput(bridge: any, args: any) {
  const state: ActiveShellState | null = bridge.activeShell;
  if (!state || state.closed || state.roomId !== bridge.roomId || args?.shellId !== state.id) {
    throw new RemoteError("not_found", "No active shell session");
  }
  const { shellId, inputId, seq } = args;
  const needsKey = state.encrypted || roomRequiresSealing(bridge, state.roomId);
  let data: unknown;
  if (needsKey) {
    if (!state.encrypted) {
      bridge.closeActiveShell("room_encrypted");
      throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
    }
    const key = currentShellKey(bridge, state.roomId);
    if (!key || args.enc !== 1 || typeof args.ct !== "string" || args.data !== undefined) {
      throw new RemoteError("unsupported", "Encrypted shell requires encrypted input");
    }
    const invalid = () => new RemoteError("bad_args", "Failed to decrypt shell input");
    if (args.ct.length > PROTOCOL.limits.shellPacketCtMax || Object.keys(args).length !== 5) throw invalid();
    const raw = decryptTextCt(key, args.ct);
    if (!raw) throw invalid();
    let body: any;
    try { body = JSON.parse(raw); } catch { throw invalid(); }
    if (body?.type !== "shell.input" || body.room !== state.roomId || body.shellId !== shellId ||
        body.inputId !== inputId || body.seq !== seq || Object.keys(body).length !== 6) throw invalid();
    data = body.data;
  } else {
    if (args.enc !== undefined || Object.keys(args).length !== 4) throw new RemoteError("bad_args");
    data = args.data;
  }
  if (typeof data !== "string" || !data) throw new RemoteError("bad_args");
  if (data.length > SHELL_INPUT_MAX_CHARS) throw new RemoteError("bad_args", "Shell input exceeds maximum chunk size");
  if (!Number.isSafeInteger(seq) || seq < 1 || typeof inputId !== "string" ||
      state.inputStreams.get(inputId) !== seq) throw new RemoteError("session_switched");
  const stdin = state.proc?.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable) throw new RemoteError("not_found", "Shell stdin is closed");
  if (state.writing) throw new RemoteError("busy");
  const accepted = { ok: true, shellId, inputId, seq };
  state.inputStreams.set(inputId, seq + 1);
  // Node accepts the bytes even when write returns false. Don't enqueue
  // more while its pipe is blocked, and never retry those same bytes.
  if (stdin.write(data)) return accepted;
  state.writing = true;
  return new Promise((resolve, reject) => {
    const release = () => {
      state.writing = false;
      stdin.off("drain", drain);
      stdin.off("close", closed);
      stdin.off("error", closed);
    };
    const closed = () => { release(); reject(new RemoteError("result_unknown")); };
    const drain = () => {
      if (state.closed || bridge.activeShell !== state) return closed();
      release();
      resolve(accepted);
    };
    stdin.once("drain", drain);
    stdin.once("close", closed);
    stdin.once("error", closed);
  });
}

export function bridgeCmdShellResize(bridge: any, args: any) {
  const s = bridge.activeShell;
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (!s || s.closed || (sid && sid !== s.id)) return { ok: false };
  const cols = bridge.clampShellSize(args?.cols, 10, 500, s.cols);
  const rows = bridge.clampShellSize(args?.rows, 4, 200, s.rows);
  bridge.resizeShellProc(s, cols, rows);
  return { ok: true, cols: s.cols, rows: s.rows };
}

export function bridgeCmdShellClose(bridge: any, args: any) {
  const s = bridge.activeShell;
  if (!s) return { ok: true };
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (sid && sid !== s.id) return { ok: true, stale: true };
  bridge.closeActiveShell("client");
  return { ok: true };
}
