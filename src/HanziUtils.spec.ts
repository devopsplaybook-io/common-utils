import { pinyinify, simplify, traditionalize } from "./HanziUtils";

describe("HanziUtils", () => {
  describe("traditionalize", () => {
    test("converts simplified characters to traditional", () => {
      expect(traditionalize("头发")).toBe("頭髮");
      expect(traditionalize("软件")).toBe("軟件");
      expect(traditionalize("中国")).toBe("中國");
      expect(traditionalize("学习中文")).toBe("學習中文");
    });

    test("resolves ambiguous characters at the phrase level", () => {
      expect(traditionalize("干杯")).toBe("乾杯");
      expect(traditionalize("后面")).toBe("後面");
      expect(traditionalize("只有")).toBe("只有");
    });

    test("keeps traditional text unchanged", () => {
      expect(traditionalize("我們都是朋友")).toBe("我們都是朋友");
    });

    test("handles empty and non-Chinese text", () => {
      expect(traditionalize("")).toBe("");
      expect(traditionalize("ABC 123")).toBe("ABC 123");
    });
  });

  describe("simplify", () => {
    test("converts traditional characters to simplified", () => {
      expect(simplify("頭髮")).toBe("头发");
      expect(simplify("軟件")).toBe("软件");
      expect(simplify("漢字")).toBe("汉字");
      expect(simplify("學習中文")).toBe("学习中文");
    });

    test("keeps simplified text unchanged", () => {
      expect(simplify("我们都是朋友")).toBe("我们都是朋友");
    });

    test("round-trips with traditionalize", () => {
      expect(simplify(traditionalize("汉字"))).toBe("汉字");
      expect(simplify(traditionalize("软件"))).toBe("软件");
    });

    test("handles empty and non-Chinese text", () => {
      expect(simplify("")).toBe("");
      expect(simplify("ABC 123")).toBe("ABC 123");
    });
  });

  describe("pinyinify", () => {
    test("returns pinyin with tone marks", () => {
      expect(pinyinify("你好")).toBe("nǐ hǎo");
      expect(pinyinify("中国")).toBe("zhōng guó");
    });

    test("renders the ü vowel with its tone mark", () => {
      expect(pinyinify("女")).toBe("nǚ");
      expect(pinyinify("绿色")).toBe("lǜ sè");
    });

    test("applies the 一 and 不 tone sandhi rules", () => {
      expect(pinyinify("一个人")).toBe("yí gè rén");
      expect(pinyinify("不对")).toBe("bú duì");
      expect(pinyinify("不好")).toBe("bù hǎo");
    });

    test("disambiguates polyphonic characters from context", () => {
      expect(pinyinify("长大")).toBe("zhǎng dà");
      expect(pinyinify("校长")).toBe("xiào zhǎng");
      expect(pinyinify("银行")).toBe("yín háng");
      expect(pinyinify("睡觉")).toBe("shuì jiào");
    });

    test("keeps non-Chinese text", () => {
      expect(pinyinify("")).toBe("");
      expect(pinyinify("ABC")).toBe("A B C");
    });
  });
});
