import { Converter } from "opencc-js";
import { pinyin } from "pinyin-pro";

const toSimplified = Converter({ from: "t", to: "cn" });
const toTraditional = Converter({ from: "cn", to: "t" });

export function simplify(text: string): string {
  return toSimplified(text);
}

export function traditionalize(text: string): string {
  return toTraditional(text);
}

export function pinyinify(text: string): string {
  return pinyin(text, { toneType: "symbol" });
}
