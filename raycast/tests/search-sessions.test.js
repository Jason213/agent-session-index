const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");

const compiledDir = process.env.COMPILED_DIR;
if (!compiledDir) {
  throw new Error("COMPILED_DIR is required");
}

const AGENT = { id: "claude", name: "Claude Code", forkable: true, desktop_app: false, fork_note: null };
const ITEM = {
  meta: { agent: "claude", native_id: "c-1", title: "标题", cwd: null, updated_at: null, message_count: 1 },
  status: "active",
  alias: null,
  snippet: { text: "", highlights: [] },
};

/** 按顺序记录提示、剪贴板与窗口调用。 */
let calls = [];
let toast;
/** 组件、图标等只用来拼界面的成员：取任何属性都得到自己。 */
const stub = new Proxy(function () {}, { get: () => stub });
const raycast = {
  getPreferenceValues: () => ({}),
  Toast: { Style: { Animated: "ANIMATED", Failure: "FAILURE" } },
  Clipboard: { copy: async (text) => void calls.push(["copy", text]) },
  showToast: async (options) => {
    calls.push(["showToast", options.title]);
    toast = { ...options, hide: async () => void calls.push(["hideToast"]) };
    return toast;
  },
  showHUD: async (text) => void calls.push(["showHUD", text]),
  closeMainWindow: async () => void calls.push(["closeMainWindow"]),
};
// 命令中三次 usePromise 依次取界面语言、agent 登记表和搜索结果。
const promised = ["zh", [AGENT], { total: 1, items: [ITEM] }];
let hook = 0;
const element = (type, props) => ({ type, props });
const replacements = {
  "@raycast/api": new Proxy(raycast, { get: (target, key) => target[key] ?? stub }),
  "@raycast/utils": { usePromise: () => ({ data: promised[hook++ % promised.length], revalidate() {} }) },
  react: { useState: (value) => [value, () => {}], useRef: () => ({}) },
  "react/jsx-runtime": { jsx: element, jsxs: element, Fragment: stub },
};

// @raycast/api 只在 Raycast 中存在，载入命令文件时换成上面的替身。
const load = Module._load;
Module._load = (request, ...rest) => replacements[request] ?? load(request, ...rest);
const { default: Command } = require(path.join(compiledDir, "search-sessions.js"));
Module._load = load;
const api = require(path.join(compiledDir, "api.js"));

/** 在渲染结果中按标题找到操作的回调；扩展自己的组件先展开再找。 */
function findAction(node, title) {
  if (Array.isArray(node)) return node.map((n) => findAction(n, title)).find(Boolean);
  if (!node?.props) return undefined;
  if (node.props.title === title && node.props.onAction) return node.props.onAction;
  if (typeof node.type === "function" && node.type !== stub) return findAction(node.type(node.props), title);
  return findAction(node.props.children, title) ?? findAction(node.props.actions, title);
}

/** 触发指定标题的操作，服务返回 result；返回期间的调用记录。 */
async function run(title, result) {
  calls = [];
  api.launchSession = async () => result;
  await findAction(Command(), title)();
  return calls;
}

test("a successful action stops the loading toast, shows the result, then closes the window", async () => {
  const launched = { launched: true, command: "/bin/sh /tmp/x.sh", error: null };
  assert.deepEqual(await run("恢复会话", launched), [
    ["showToast", "正在恢复会话…"],
    ["hideToast"],
    ["showHUD", "已在终端中恢复 Claude Code 会话"],
    ["closeMainWindow"],
  ]);
  assert.deepEqual(await run("Fork 会话", launched), [
    ["showToast", "正在 fork 会话…"],
    ["hideToast"],
    ["showHUD", "已在终端中 fork Claude Code 会话"],
    ["closeMainWindow"],
  ]);
  assert.deepEqual(await run("复制恢复命令", { ...launched, launched: false }), [
    ["copy", "/bin/sh /tmp/x.sh"],
    ["showHUD", "命令已复制，只能使用一次"],
    ["closeMainWindow"],
  ]);
});

test("a failed resume keeps the window open and turns the loading toast into an error", async () => {
  assert.deepEqual(await run("恢复会话", { launched: false, command: "/bin/sh /tmp/x.sh", error: "cmux 没有运行" }), [
    ["showToast", "正在恢复会话…"],
    ["copy", "/bin/sh /tmp/x.sh"],
  ]);
  assert.deepEqual([toast.style, toast.title], ["FAILURE", "cmux 没有运行"]);
});
