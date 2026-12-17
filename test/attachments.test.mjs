// 執行：node --test test/attachments.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import { attachmentContent, streamChat } from "../src/chat.js";

const OOXML = "application/vnd.openxmlformats-officedocument.";
const uploads = (bytes) => ({ get: async () => ({ arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }) });
const read = (bytes, name, mime) => attachmentContent({ file_gcs_path: "u/x", file_name: name, file_mime_type: mime }, { UPLOADS: uploads(bytes) }, "u/");
const docx = zipSync({
  "word/document.xml": strToU8('<w:document><w:p><w:r><w:t>測試代碼</w:t></w:r><w:r><w:t xml:space="preserve"> MAPLE-731</w:t></w:r></w:p><w:p><w:r><w:t>第二段 &amp; 結尾</w:t></w:r></w:p></w:document>'),
  "word/media/big.png": new Uint8Array(6 * 1024 * 1024)
});

test("DOCX 會解析成文字，含大圖或缺少檔案類型也可以", async () => {
  for (const mime of [`${OOXML}wordprocessingml.document`, ""]) {
    const part = await read(docx, "a.docx", mime);
    assert.match(part.text, /測試代碼 MAPLE-731\n第二段 & 結尾/);
    assert.doesNotMatch(part.text, /PK\u0003/);
  }
});
test("PPTX 與 XLSX 會解析成文字", async () => {
  const pptx = zipSync({ "ppt/slides/slide1.xml": strToU8("<a:t>簡報標題</a:t>") });
  assert.match((await read(pptx, "a.pptx", `${OOXML}presentationml.presentation`)).text, /簡報標題/);
  const xlsx = zipSync({ "xl/sharedStrings.xml": strToU8("<sst><si><t>收入</t></si></sst>"), "xl/worksheets/sheet1.xml": strToU8('<row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row>') });
  assert.match((await read(xlsx, "a.xlsx", `${OOXML}spreadsheetml.sheet`)).text, /收入\n42/);
});
test("PDF 用 file 格式；純文字、JSON、圖片維持原樣", async () => {
  const pdf = await read(strToU8("%PDF-1.4"), "a.pdf", "application/pdf");
  assert.equal(pdf.type, "file");
  assert.equal(pdf.file.file_data, `data:application/pdf;base64,${btoa("%PDF-1.4")}`);
  assert.match((await read(strToU8('{"a":1}'), "a.json", "application/json")).text, /\{"a":1\}/);
  assert.equal((await read(strToU8("x"), "a.png", "image/png")).type, "image_url");
});

async function chat(t, streams) {
  const calls = [], writes = [];
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (!body.stream) return new Response("{}", { status: 500 });
    calls.push(body.model);
    const next = streams.shift();
    return typeof next === "number" ? new Response("x", { status: next }) : new Response(next.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  const statement = (sql, args = []) => ({ bind: (...a) => statement(sql, a), first: async () => null, all: async () => ({ results: [] }), run: async () => { writes.push(sql); return {}; } });
  const env = { OPENROUTER_API_KEY: "test", DB: { prepare: (sql) => statement(sql) } };
  const req = new Request("https://x/chat/stream", { method: "POST", body: JSON.stringify({ session_id: "s", message: "你好" }) });
  const res = await streamChat(req, env, { uid: "u", email: "t@example.com" });
  const events = (await res.text()).split("\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)));
  return { calls, events, text: events.filter((e) => e.type === "token").map((e) => e.content).join(""), types: events.map((e) => e.type), saved: writes.some((s) => s.includes("INTO sessions")), logged: writes.filter((s) => s.includes("INTO usage_logs")).length };
}
const say = (content) => ({ choices: [{ delta: { content } }] });
const fail = (code) => ({ error: { code, message: "bad" }, choices: [{ delta: { content: "" }, finish_reason: "error" }] });

test("正常回答不受影響", async (t) => {
  const r = await chat(t, [[say("正常"), say("回答內容")]]);
  assert.equal(r.text, "正常回答內容");
  assert.equal(r.calls.length, 1);
  assert.deepEqual([r.types.at(-1), r.saved, r.logged], ["done", true, 1]);
});
for (const [name, first] of [["空白回答", [say("")]], ["串流錯誤", [fail(502)]]]) test(`${name}會換另一個模型`, async (t) => {
  const r = await chat(t, [first, [say("備援回答")]]);
  assert.equal(r.text, "備援回答");
  assert.equal(new Set(r.calls).size, 2);
  assert.deepEqual([r.types.at(-1), r.saved, r.logged], ["done", true, 1]);
});
test("全部失敗會顯示錯誤，不存空白回答", async (t) => {
  for (const second of [[say("")], 500]) {
    const r = await chat(t, [[say("")], second]);
    assert.match(r.events.at(-1).message, /沒有產生回答/);
    assert.deepEqual([r.types.at(-1), r.saved, r.logged], ["error", false, 1]);
    t.mock.restoreAll();
  }
});
test("餘額不足不換模型", async (t) => {
  const r = await chat(t, [[fail(402)], [say("x")]]);
  assert.equal(r.calls.length, 1);
  assert.match(r.events.at(-1).message, /額度不足/);
});
test("回答到一半中斷會保留內容並註明", async (t) => {
  const r = await chat(t, [[say("前半段內容"), fail(502)]]);
  assert.match(r.text, /^前半段內容[\s\S]*中途中斷/);
  assert.equal(r.calls.length, 1);
});
