# 接入示例

以下示例假设网关运行在 `http://127.0.0.1:4786`，Token 为 `$GW_TOKEN`。所有示例都只通过网关 API 交互，不接触 CDP 或上游 CLI。

```bash
export GW=http://127.0.0.1:4786
export GW_TOKEN=change-me
```

## 1. curl 快速上手

### 健康检查

```bash
curl -fsS $GW/healthz
```

### 创建会话、打开页面、读取快照

```bash
# 创建会话（返回的 id 记为 SID）
SID=$(curl -fsS -X POST $GW/api/v1/sessions \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"label":"demo"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["session"]["id"])')

# 打开页面
curl -fsS -X POST $GW/api/v1/sessions/$SID/open \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/login"}'

# 获取快照（交互元素 + refs）
curl -fsS -X POST $GW/api/v1/sessions/$SID/snapshot \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' -d '{}'
```

快照响应示例：

```json
{
  "tabId": "t_1a2b3c4d5e",
  "url": "https://example.com/login",
  "title": "登录",
  "snapshot": "- heading \"登录\" [level=1, ref=e1]\n- textbox \"用户名\" [ref=e2]\n- textbox \"密码\" [ref=e3]\n- button \"登录\" [ref=e4]",
  "refs": { "e1": {"role":"heading","name":"登录"}, "e2": {"role":"textbox","name":"用户名"} }
}
```

### 填写、点击、提取正文

```bash
curl -fsS -X POST $GW/api/v1/sessions/$SID/fill \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"ref":"@e2","text":"alice"}'

curl -fsS -X POST $GW/api/v1/sessions/$SID/fill \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"ref":"@e3","text":"my-password"}'

# click 会返回点击后的新鲜快照
curl -fsS -X POST $GW/api/v1/sessions/$SID/click \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"ref":"@e4"}'

# 等待文本出现后提取正文
curl -fsS -X POST $GW/api/v1/sessions/$SID/wait \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"欢迎","timeoutMs":8000}'

curl -fsS -X POST $GW/api/v1/sessions/$SID/extract \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' -d '{}'
```

### 截图

```bash
curl -fsS -X POST $GW/api/v1/sessions/$SID/screenshot \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"format":"png"}' > shot.json

python3 - <<'EOF'
import base64, json
data = json.load(open("shot.json"))
open("shot.png", "wb").write(base64.b64decode(data["data"]))
print(data["mimeType"], data["bytes"])
EOF
```

### 多标签页

```bash
# 新建标签页（会成为活动标签）
T2=$(curl -fsS -X POST $GW/api/v1/sessions/$SID/tabs \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/docs"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["tab"]["id"])')

# 定向在某个标签页上操作（不传 tabId 则作用于活动标签）
curl -fsS -X POST $GW/api/v1/sessions/$SID/snapshot \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"tabId\":\"$T2\"}"

# 切换活动标签 / 关闭标签
curl -fsS -X POST $GW/api/v1/sessions/$SID/tabs/$T2/activate \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' -d '{}'
curl -fsS -X DELETE $GW/api/v1/sessions/$SID/tabs/$T2 \
  -H "Authorization: Bearer $GW_TOKEN"
```

### 上传文件

```bash
# 1) 上传到网关上传区
FILE_ID=$(curl -fsS -X POST "$GW/api/v1/sessions/$SID/files?filename=resume.pdf" \
  -H "Authorization: Bearer $GW_TOKEN" \
  --data-binary @./resume.pdf | python3 -c 'import sys,json;print(json.load(sys.stdin)["fileId"])')

# 2) 在页面文件输入框上传（ref 指向 input[type=file]）
curl -fsS -X POST $GW/api/v1/sessions/$SID/upload \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"ref\":\"@e5\",\"fileIds\":[\"$FILE_ID\"]}"
```

### 下载文件

```bash
# ref 指向会触发下载的链接/按钮
DL=$(curl -fsS -X POST $GW/api/v1/sessions/$SID/download \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d '{"ref":"@e6"}')

echo "$DL"
curl -fsS -H "Authorization: Bearer $GW_TOKEN" \
  "$GW$(echo "$DL" | python3 -c 'import sys,json;print(json.load(sys.stdin)["download"]["contentPath"])')" -o report.txt
```

### 人工接管（HTTP 部分）

```bash
# 申请接管，得到 controllerToken
TK=$(curl -fsS -X POST $GW/api/v1/sessions/$SID/takeover \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' -d '{}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["controllerToken"])')

# 此时 AI 操作被拒绝（409 human_takeover）
curl -s -o /dev/null -w '%{http_code}\n' -X POST $GW/api/v1/sessions/$SID/snapshot \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' -d '{}'

# 交还 AI
curl -fsS -X POST $GW/api/v1/sessions/$SID/release \
  -H "Authorization: Bearer $GW_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"controllerToken\":\"$TK\"}"
```

## 2. Node.js 极简客户端

```ts
export class BrowserGateway {
  constructor(private base: string, private token: string, private sessionId: string) {}

  static async createSession(base: string, token: string, label = "agent"): Promise<BrowserGateway> {
    const res = await fetch(`${base}/api/v1/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ label }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`${data.error?.code}: ${data.error?.message}`);
    return new BrowserGateway(base, token, data.session.id);
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`${this.base}/api/v1/sessions/${this.sessionId}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) {
      const err: any = new Error(data.error?.message ?? `HTTP ${res.status}`);
      err.code = data.error?.code;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  open(url: string, tabId?: string) { return this.call("POST", "/open", { url, tabId }); }
  snapshot(tabId?: string) { return this.call("POST", "/snapshot", { tabId }); }
  click(ref: string, tabId?: string) { return this.call("POST", "/click", { ref, tabId }); }
  fill(ref: string, text: string, tabId?: string) { return this.call("POST", "/fill", { ref, text, tabId }); }
  press(key: string, tabId?: string) { return this.call("POST", "/press", { key, tabId }); }
  waitText(text: string, timeoutMs = 10000) { return this.call("POST", "/wait", { text, timeoutMs }); }
  extract(tabId?: string) { return this.call("POST", "/extract", { tabId }); }
  screenshot(format: "png" | "jpeg" = "png") { return this.call("POST", "/screenshot", { format }); }
  newTab(url: string) { return this.call("POST", "/tabs", { url }); }
}

// 使用示例
const gw = await BrowserGateway.createSession("http://127.0.0.1:4786", process.env.GW_TOKEN!, "demo");
try {
  await gw.open("https://example.com/");
  const snap = await gw.snapshot();
  console.log(snap.snapshot);
  const text = await gw.extract();
  console.log(text.content.slice(0, 200));
} finally {
  await fetch(`http://127.0.0.1:4786/api/v1/sessions/${gw["sessionId"]}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${process.env.GW_TOKEN}` },
  });
}
```

## 3. Python 客户端（标准库）

```python
import json, urllib.request, urllib.error

class Gateway:
    def __init__(self, base, token, session_id):
        self.base, self.token, self.session_id = base, token, session_id

    @classmethod
    def create_session(cls, base, token, label="agent"):
        req = urllib.request.Request(
            f"{base}/api/v1/sessions",
            data=json.dumps({"label": label}).encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req) as res:
            session_id = json.load(res)["session"]["id"]
        return cls(base, token, session_id)

    def call(self, method, path, body=None, raw=False):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Authorization": f"Bearer {self.token}"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"{self.base}/api/v1/sessions/{self.session_id}{path}",
            data=data, headers=headers, method=method,
        )
        try:
            with urllib.request.urlopen(req) as res:
                return res.read() if raw else json.load(res)
        except urllib.error.HTTPError as e:
            payload = json.loads(e.read() or b"{}")
            raise RuntimeError(f'{payload.get("error", {}).get("code")}: {payload.get("error", {}).get("message")}')

    def open(self, url, tab_id=None):
        return self.call("POST", "/open", {"url": url, **({"tabId": tab_id} if tab_id else {})})

    def snapshot(self, tab_id=None):
        return self.call("POST", "/snapshot", {"tabId": tab_id} if tab_id else {})

    def click(self, ref):
        return self.call("POST", "/click", {"ref": ref})

    def fill(self, ref, text):
        return self.call("POST", "/fill", {"ref": ref, "text": text})

    def extract(self):
        return self.call("POST", "/extract", {})

gw = Gateway.create_session("http://127.0.0.1:4786", "change-me", "demo")
gw.open("https://example.com/")
print(gw.snapshot()["snapshot"])
print(gw.extract()["content"][:200])
```

## 4. 实时画面与人工接管（Node.js + ws）

```ts
import WebSocket from "ws";

const base = "http://127.0.0.1:4786";
const token = process.env.GW_TOKEN!;
const sessionId = process.argv[2];
const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

// 1) 观察（不接管也能收到帧）
const ws = new WebSocket(`ws://127.0.0.1:4786/api/v1/sessions/${sessionId}/stream?token=${encodeURIComponent(token)}`);
let frameMeta: any = null;
ws.on("open", () => {
  ws.send(JSON.stringify({ type: "config", maxFps: 8, pacing: "ack" }));
});
ws.on("message", (raw) => {
  const msg = JSON.parse(String(raw));
  if (msg.type === "frame") {
    frameMeta = msg.metadata;
    // 帧数据为 msg.data (base64 JPEG)，宽高比例对应 metadata.deviceWidth/deviceHeight
    ws.send(JSON.stringify({ type: "ack", seq: msg.seq }));
  } else if (msg.type === "status") {
    console.log("status", msg);
  } else if (msg.type === "controller") {
    console.log("controller", msg);
  } else if (msg.type === "error") {
    console.log("error", msg.code, msg.message);
  }
});

// 2) 接管并绑定控制通道
const tkRes = await fetch(`${base}/api/v1/sessions/${sessionId}/takeover`, { method: "POST", headers: auth, body: "{}" });
const { controllerToken } = await tkRes.json();
ws.send(JSON.stringify({ type: "controller", token: controllerToken }));

// 3) 发送点击（页面 CSS 像素坐标，例如 390×780 视口内中心点击）
function click(x: number, y: number) {
  ws.send(JSON.stringify({ type: "input_mouse", eventType: "mousePressed", x, y, button: "left", clickCount: 1 }));
  ws.send(JSON.stringify({ type: "input_mouse", eventType: "mouseReleased", x, y, button: "left", clickCount: 1 }));
}
click(195, 390);

// 4) 交还 AI
await fetch(`${base}/api/v1/sessions/${sessionId}/release`, {
  method: "POST",
  headers: auth,
  body: JSON.stringify({ controllerToken }),
});
ws.close();
```

浏览器端（前端）接流要点：

```js
const ws = new WebSocket(`ws://${location.host}/api/v1/sessions/${id}/stream?token=${encodeURIComponent(token)}`);
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type === "frame") img.src = `data:image/jpeg;base64,${msg.data}`;
};
// 接管后：根据 img 点击位置换算 CSS 坐标
// cssX = (clientX - rect.left) / rect.width * meta.deviceWidth
// cssY = (clientY - rect.top) / rect.height * meta.deviceHeight
```

## 5. 给 AI Agent 的工具映射示例（供 Pi Mobile 主仓接入参考）

会话由接入层在服务端绑定（不要把 `sessionId` 暴露给模型输入）；每个工具映射到网关 API：

```json
[
  { "name": "browser_open", "description": "打开网址（无标签页时新建，否则导航当前活动标签）",
    "parameters": { "type": "object", "properties": { "url": { "type": "string" } }, "required": ["url"], "additionalProperties": false },
    "endpoint": "POST /api/v1/sessions/{sessionId}/open" },
  { "name": "browser_snapshot", "description": "读取当前页面可交互元素与引用（导航后需要重新获取）",
    "parameters": { "type": "object", "properties": {}, "additionalProperties": false },
    "endpoint": "POST /api/v1/sessions/{sessionId}/snapshot" },
  { "name": "browser_click", "description": "点击最新快照中的元素引用，返回新快照",
    "parameters": { "type": "object", "properties": { "ref": { "type": "string", "pattern": "^@e\\d+$" } }, "required": ["ref"], "additionalProperties": false },
    "endpoint": "POST /api/v1/sessions/{sessionId}/click" },
  { "name": "browser_fill", "description": "清空并填写输入框；密码建议交给人工接管",
    "parameters": { "type": "object", "properties": { "ref": { "type": "string" }, "text": { "type": "string" } }, "required": ["ref", "text"], "additionalProperties": false },
    "endpoint": "POST /api/v1/sessions/{sessionId}/fill" },
  { "name": "browser_screenshot", "description": "页面截图（仅在需要视觉信息时使用）",
    "parameters": { "type": "object", "properties": { "format": { "enum": ["png", "jpeg"] } }, "additionalProperties": false },
    "endpoint": "POST /api/v1/sessions/{sessionId}/screenshot" },
  { "name": "browser_tabs", "description": "列出/新建/切换/关闭本会话标签页",
    "parameters": { "type": "object", "properties": { "action": { "enum": ["list", "new", "activate", "close"] }, "tabId": { "type": "string" }, "url": { "type": "string" } }, "required": ["action"], "additionalProperties": false },
    "endpoint": "GET/POST/DELETE /api/v1/sessions/{sessionId}/tabs" }
]
```

接入层处理要点：

- `409 human_takeover`：把错误友好的回传给模型（“人工接管中，请等待交还”），不要重试轰炸。
- `410 tab_gone`：提示模型重新 `browser_open` 或 `browser_tabs`。
- 截图接口返回 base64，可直接转成模型的多模态图片块。
- 日志与快照已脱敏，但模型输入仍应避免提交真实密钥；密码优先让用户在管理后台接管输入。

## 6. 错误处理示例

```ts
async function safeCall(fn: () => Promise<any>) {
  try {
    return await fn();
  } catch (err: any) {
    switch (err.code) {
      case "human_takeover":
        return { content: "会话正处于人工接管中，请等用户交还控制权后再继续。" };
      case "tab_gone":
        return { content: "标签页已失效，请重新打开网址。" };
      case "forbidden_url":
        return { content: "该网址被网关安全策略拒绝（只允许 http/https，且不能访问网关/调试端口）。" };
      case "timeout":
        return { content: "页面等待超时，可稍后重试或重新获取快照。" };
      default:
        return { content: `浏览器操作失败：${err.message}` };
    }
  }
}
```
