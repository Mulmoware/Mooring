import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * 输入法正在组字时的按键（选词的回车、取消组字的 Esc），不能当成「确认 / 取消」。
 * macOS 的 WebKit 先结束组字再发 keydown，选词那次回车的 isComposing 已经是 false，只能靠 keyCode 229 认出来。
 */
export function isImeKey(e: KeyboardEvent | { nativeEvent: KeyboardEvent }): boolean {
  const n = "nativeEvent" in e ? e.nativeEvent : e;
  return n.isComposing || n.keyCode === 229;
}
