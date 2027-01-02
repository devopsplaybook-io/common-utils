import { ListWord } from "./ListWord";

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("ListWord", () => {
  test("creates with a generated UUID v4 id", () => {
    const word = new ListWord();
    expect(word.id).toMatch(UUID_V4_RE);
  });

  test("generates a distinct id per instance", () => {
    expect(new ListWord().id).not.toBe(new ListWord().id);
  });

  test("can set chinese and pinyin properties", () => {
    const word = new ListWord();
    word.chineseSimplified = "你好";
    word.chineseTraditional = "你好";
    word.pinyin = "nǐ hǎo";

    expect(word.chineseSimplified).toBe("你好");
    expect(word.chineseTraditional).toBe("你好");
    expect(word.pinyin).toBe("nǐ hǎo");
  });

  test("default properties are undefined", () => {
    const word = new ListWord();
    expect(word.chineseSimplified).toBeUndefined();
    expect(word.chineseTraditional).toBeUndefined();
    expect(word.pinyin).toBeUndefined();
  });
});
