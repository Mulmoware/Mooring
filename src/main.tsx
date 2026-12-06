import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./theme/theme";
import App from "./App";

// 屏蔽 WebView 自带的右键菜单（Reload / Inspect Element 等），应用里需要的菜单自己画；
// 输入框和编辑器里保留系统的剪切 / 复制 / 粘贴菜单。
document.addEventListener("contextmenu", (e) => {
  const el = e.target as HTMLElement | null;
  if (el?.closest("input, textarea, [contenteditable='true']")) return;
  e.preventDefault();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
