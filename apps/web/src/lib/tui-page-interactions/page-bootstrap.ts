/**
 * The Worker's markup is the document. The platform injects
 * an origin base and the submission bridge. Pages without their own callback
 * also receive a small inline reply form so review-only HTML remains actionable.
 */
export function workerPageBootstrapScript(input: { interactionId: string; publicPath: string; submissionPending?: boolean; reviewCommandId?: string }): string {
  const submissionEndpoint = `/api/loop-interactions/${input.interactionId}/submissions`;
  return `
(function () {
  var endpoint = ${JSON.stringify(submissionEndpoint)};
  var submissionId = null;
  var previousPayload = null;
  var sending = false;
  var pending = ${input.submissionPending === true};
  var body = "";
  var form = document.getElementById("humanthread-review-submission");
  var reply = form && form.querySelector("textarea");
  var button = form && form.querySelector("button");
  function lock(locked) {
    if (button) button.disabled = locked;
    if (reply) reply.disabled = locked;
  }
  var answers = {};
  var status = null;
  function element() {
    if (status) return status;
    status = document.createElement("div");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    status.style.cssText = "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:2147483647;padding:10px 16px;border-radius:8px;font:14px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;box-shadow:0 6px 20px rgba(15,23,42,0.18);max-width:80vw;text-align:center;display:none";
    document.body.appendChild(status);
    return status;
  }
  function show(text, tone) {
    var node = element();
    node.textContent = text;
    node.style.display = "block";
    node.style.background = tone === "error" ? "#fef2f2" : "#ecfdf5";
    node.style.color = tone === "error" ? "#b42318" : "#116329";
    node.style.border = tone === "error" ? "1px solid #fecaca" : "1px solid #bbf7d0";
  }
  function submit() {
    if (sending || pending) return;
    var signature = JSON.stringify({ answers: answers, body: body });
    if (signature !== previousPayload) { submissionId = null; previousPayload = signature; }
    sending = true;
    lock(true);
    submissionId = submissionId || (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Date.now()));
    show("正在提交…", "ok");
    fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ submissionId: submissionId, answers: answers, body: body, reviewCommandId: ${JSON.stringify(input.reviewCommandId)} })
    }).then(function (response) {
      return response.json().then(function (payload) { return { ok: response.ok, payload: payload }; });
    }).then(function (result) {
      if (!result.ok || !result.payload || result.payload.ok !== true) {
        if (result.payload && result.payload.errorCode === "interaction_submission_pending") {
          pending = true;
          show("已提交，等待 Worker 接收；接收后流程将继续。", "ok");
          return;
        }
        if (result.payload && result.payload.errorCode === "interaction_revision_changed") {
          pending = true;
          show("规划已更新，请刷新页面后审阅最新内容。", "error");
          window.dispatchEvent(new CustomEvent("humanthread:page-submit-failed", { detail: result.payload }));
          return;
        }
        sending = false;
        lock(false);
        show(result.payload && result.payload.errorCode === "unauthorized" ? "登录已失效，请重新登录后提交。" : "提交失败，请重试。", "error");
        window.dispatchEvent(new CustomEvent("humanthread:page-submit-failed", { detail: result.payload }));
        return;
      }
      pending = true;
      show(result.payload.result && result.payload.result.status === "submitted" ? "回答已接收，执行继续中。" : "已提交，等待 Worker 接收；接收后流程将继续。", "ok");
      window.dispatchEvent(new CustomEvent("humanthread:page-submitted", { detail: result.payload.result || {} }));
    })["catch"](function () {
      sending = false;
      lock(false);
      show("提交失败，请重试。", "error");
      window.dispatchEvent(new CustomEvent("humanthread:page-submit-failed", {}));
    });
  }
  window.addEventListener("message", function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (data.type === "humanthread:page-answers" && data.answers && typeof data.answers === "object") {
      answers = data.answers;
      return;
    }
    if (data.type === "humanthread:page-submit") {
      if (data.answers && typeof data.answers === "object") answers = data.answers;
      if (typeof data.body === "string") body = data.body;
      submit();
    }
  });
  if (form) form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!reply.value.trim()) { show("请先填写确认口令或修改意见。", "error"); reply.focus(); return; }
    body = reply.value;
    submit();
  });
  if (pending) { lock(true); show("已提交，等待 Worker 接收；接收后流程将继续。", "ok"); }
})();
`.trim();
}

/**
 * Preserves the Worker document and its own callbacks. A review-only document
 * gets a reply form at the end, without an iframe or another application shell.
 */
export function withWorkerPageBootstrap(
  html: string,
  input: { interactionId: string; publicPath: string; submissionPending?: boolean; reviewCommandId?: string },
): string {
  const baseTag = `<base href="${input.publicPath}/">`;
  const hasSubmission = /humanthread:page-submit/u.test(html);
  const form = hasSubmission ? "" : `<section id="humanthread-review-submission-area" aria-label="提交审阅意见" style="box-sizing:border-box;max-width:960px;margin:24px auto;padding:24px;border:1px solid #ccd5e1;border-radius:12px;background:#fff;color:#17233a;font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<h2 style="margin:0 0 8px;font-size:18px">提交审阅意见</h2>
<p style="margin:0 0 16px;color:#5d6b83">在本页填写上方提供的确认口令或具体修改意见，然后提交。提交后等待执行节点接收，无需返回任务页。</p>
<form id="humanthread-review-submission"><label for="humanthread-review-reply">确认口令或修改意见</label><textarea id="humanthread-review-reply" aria-label="审阅意见" maxlength="20000" required placeholder="填写确认口令或具体修改意见" style="box-sizing:border-box;display:block;width:100%;min-height:96px;margin:8px 0 12px;padding:12px;background:#fff;color:#17233a;color-scheme:light;border:1px solid #ccd5e1;border-radius:6px;font:inherit;resize:vertical"></textarea><button type="submit" style="padding:10px 20px;border:0;border-radius:6px;background:#1f883d;color:#fff;font:inherit;cursor:pointer">提交审阅意见</button></form></section>`;
  const script = `${form}<script>${workerPageBootstrapScript(input)}</script>`;
  const isDocument = /<html[\s>]/iu.test(html) || /<head[\s>]/iu.test(html) || /<body[\s>]/iu.test(html);
  if (!isDocument) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${baseTag}</head><body>${html}${script}</body></html>`;
  }
  let output = html;
  if (/<head[^>]*>/iu.test(output)) {
    output = output.replace(/<head[^>]*>/iu, (match) => `${match}${baseTag}`);
  } else if (/<html[^>]*>/iu.test(output)) {
    output = output.replace(/<html[^>]*>/iu, (match) => `${match}<head>${baseTag}</head>`);
  } else {
    output = `${baseTag}${output}`;
  }
  if (/<\/body>/iu.test(output)) return output.replace(/<\/body>/iu, `${script}</body>`);
  return `${output}${script}`;
}

/** Terminal or unreachable states still need a readable page of their own. */
export function renderWorkerPageNotice(input: {
  title: string;
  message: string;
  refreshSeconds?: number;
  detail?: string;
}): string {
  const refresh = input.refreshSeconds
    ? `<meta http-equiv="refresh" content="${input.refreshSeconds}">`
    : "";
  const detail = input.detail
    ? `<p class="detail">诊断码：${escapeHtml(input.detail)}</p>`
    : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refresh}<title>${escapeHtml(input.title)}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f8fb;color:#17233a;font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
main{max-width:32rem;padding:32px;background:#fff;border:1px solid #dde4ee;border-radius:12px;text-align:center}
h1{margin:0 0 8px;font-size:17px}
p{margin:0;color:#5d6b83}
.detail{margin-top:10px;font-size:12px;color:#8a97ab}
</style>
</head>
<body><main><h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.message)}</p>${detail}</main></body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;");
}
