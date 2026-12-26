// Deploy alongside verify.html. The verifier does not need a login to
// check the running service, the HTML entry point or its static files.
const I18N = {
  en: {
    heading: "Connection check", open: "Open viewer", service: "Relay", page: "Web files", retry: "Check again",
    account: "Viewer sign-in", note: "Optional. The token goes only to this relay and is never saved.",
    token: "Viewer token", go: "Check sign-in", idle: "Not checked", pending: "Checking…", ok: "Passed",
    failed: "Check failed", incompatible: "Protocol 5 required", denied: "Sign-in refused",
  },
  "zh-CN": {
    heading: "连接检查", open: "打开网页端", service: "中继服务", page: "网页资源", retry: "重新检查",
    account: "查看端登录", note: "此项可选。令牌仅发送到当前中继，不会保存。",
    token: "查看令牌", go: "验证登录", idle: "尚未检查", pending: "正在检查…", ok: "通过",
    failed: "检查失败", incompatible: "需要协议版本 5", denied: "登录被拒绝",
  },
  es: {
    heading: "Comprobar conexión", open: "Abrir visor", service: "Servidor", page: "Archivos web", retry: "Volver a comprobar",
    account: "Acceso al visor", note: "Opcional. El token solo se envía a este servidor y nunca se guarda.",
    token: "Token del visor", go: "Verificar acceso", idle: "Sin verificar", pending: "Comprobando…", ok: "Correcto",
    failed: "Error al comprobar", incompatible: "Se requiere el protocolo 5", denied: "Acceso denegado",
  },
  fr: {
    heading: "Vérifier la connexion", open: "Ouvrir l’interface", service: "Relais", page: "Fichiers web", retry: "Revérifier",
    account: "Accès à l’interface", note: "Facultatif. Le jeton est envoyé uniquement à ce relais et n’est jamais enregistré.",
    token: "Jeton d’accès", go: "Vérifier l’accès", idle: "Non vérifié", pending: "Vérification…", ok: "Réussi",
    failed: "Échec", incompatible: "Protocole 5 requis", denied: "Accès refusé",
  },
  ja: {
    heading: "接続チェック", open: "ビューアーを開く", service: "リレー", page: "ウェブファイル", retry: "再確認",
    account: "ビューアーのログイン", note: "任意です。トークンはこのリレーにのみ送信され、保存されません。",
    token: "閲覧用トークン", go: "ログインを確認", idle: "未確認", pending: "確認中…", ok: "正常",
    failed: "確認に失敗", incompatible: "プロトコル 5 が必要です", denied: "ログイン拒否",
  },
  ko: {
    heading: "연결 확인", open: "뷰어 열기", service: "릴레이", page: "웹 파일", retry: "다시 확인",
    account: "뷰어 로그인", note: "선택 사항입니다. 토큰은 이 릴레이에만 전송되며 저장되지 않습니다.",
    token: "뷰어 토큰", go: "로그인 확인", idle: "확인 전", pending: "확인 중…", ok: "통과",
    failed: "확인 실패", incompatible: "프로토콜 5가 필요합니다", denied: "로그인 거부됨",
  },
};
function matchLanguageTag(tag) {
  if (typeof tag !== "string") return null;
  const primary = tag.trim().toLowerCase().replace(/_/g, "-").split("-")[0];
  if (primary === "zh") return "zh-CN";
  if (primary === "ja") return "ja";
  if (primary === "ko") return "ko";
  if (primary === "es") return "es";
  if (primary === "fr") return "fr";
  if (primary === "en") return "en";
  return null;
}

function resolveLang() {
  try {
    const env = JSON.parse(localStorage.getItem("pi_remote_pi_settings_v2") || "null");
    const saved = env?.v === 1 && env.prefs && typeof env.prefs === "object" && !Array.isArray(env.prefs)
      ? env.prefs.language
      : null;
    if (typeof saved === "string" && Object.hasOwn(I18N, saved)) return saved;
  } catch {}
  try {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    if (nav) {
      if (Array.isArray(nav.languages)) {
        for (const entry of nav.languages) {
          const matched = matchLanguageTag(entry);
          if (matched) return matched;
        }
      }
      return matchLanguageTag(nav.language) || "en";
    }
  } catch {}
  return "en";
}

const language = resolveLang();
const copy = I18N[language] || I18N.en;
const byId = id => document.getElementById(id);
document.documentElement.lang = language;
document.title = copy.heading + " · Pi Remote";
for (const id of ["open", "heading", "service", "page", "retry", "account", "note", "go"]) {
  byId(id).textContent = copy[id];
}
const field = byId("tok");
field.placeholder = copy.token;
field.setAttribute("aria-label", copy.token);
const status = (id, state, label = state) => {
  const output = byId(id);
  output.dataset.state = state;
  output.textContent = copy[label] || copy.failed;
};

const pageURL = new URL(document.URL);
const base = new URL("./", pageURL);
const sameSite = pageURL.protocol === "https:" || pageURL.protocol === "http:";
if (sameSite && (pageURL.search || pageURL.hash)) globalThis.history.replaceState(null, "", pageURL.origin + pageURL.pathname);
byId("origin").textContent = pageURL.host;
status("auth", "idle");

async function get(name) {
  const url = new URL(name, base);
  if (!sameSite || url.origin !== pageURL.origin) throw new Error();
  const response = await fetch(url, {
    credentials: "omit", mode: "same-origin", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error();
  return response;
}

async function service() {
  const result = await (await get("healthz")).json();
  if (result?.ok !== true || !Number.isInteger(result.proto)) throw new Error();
  if (result.proto !== 5) return status("health", "bad", "incompatible");
  status("health", "ok");
  return true;
}

async function assets() {
  const html = await (await get("")).text();
  // A cache can serve a different release from the relay behind it. Read
  // the build marker as text so this check never loads embedded resources.
  const tags = html.replace(/<!--[\s\S]*?-->/g, "").match(/<meta name="pi-relay-protocol"[^>]*>/g);
  if (tags?.length !== 1 || tags[0] !== '<meta name="pi-relay-protocol" content="5">') {
    return status("assets", "bad", "incompatible");
  }
  const files = [...html.matchAll(/(?:src|href)=["']\/(assets\/[a-zA-Z0-9_.-]+\.(?:js|css))["']/g)].map(match => match[1]);
  const names = [".js", ".css"].map(ext => files.find(name => name.endsWith(ext)));
  await Promise.all(names.map(async name => {
    if (!name) throw new Error();
    const response = await get(name);
    const type = response.headers.get("Content-Type") || "";
    if (!(name.endsWith(".js") ? /javascript/i : /text\/css/i).test(type) || !(await response.blob()).size) throw new Error();
  }));
  status("assets", "ok");
  return true;
}

async function check() {
  byId("retry").disabled = byId("go").disabled = true;
  status("health", "pending");
  status("assets", "pending");
  status("auth", "idle");
  const [healthy, ready] = await Promise.all([
    service().catch(() => status("health", "bad")),
    assets().catch(() => status("assets", "bad")),
  ]);
  byId("go").disabled = !(healthy && ready);
  byId("retry").disabled = false;
}

function authenticate(token) {
  return new Promise(resolve => {
    const url = new URL(base);
    url.protocol = pageURL.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    const timer = setTimeout(() => finish("failed"), 12000);
    function finish(outcome) {
      clearTimeout(timer);
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      token = "";
      ws.close();
      resolve(outcome);
    }
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "auth", role: "viewer", proto: 5, token }));
      token = "";
    };
    ws.onmessage = event => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "auth_result") {
          finish(msg.ok && msg.proto === 5 && msg.accountId && msg.boot ? "ok" : "denied");
        } else if (msg.type === "error") finish("failed");
      } catch { finish("failed"); }
    };
    ws.onclose = ws.onerror = () => finish("failed");
  });
}

field.form.addEventListener("submit", async event => {
  event.preventDefault();
  if (!sameSite || !field.value.trim() || byId("go").disabled) return;
  field.disabled = byId("go").disabled = byId("retry").disabled = true;
  status("auth", "pending");
  const decision = authenticate(field.value.trim());
  field.value = "";
  const outcome = await decision.catch(() => "failed");
  status("auth", outcome === "ok" ? "ok" : "bad", outcome);
  field.disabled = byId("go").disabled = byId("retry").disabled = false;
});
byId("retry").addEventListener("click", check);
void check();
