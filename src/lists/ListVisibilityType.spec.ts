import { ListVisibilityType } from "./ListVisibilityType";

describe("ListVisibilityType", () => {
  test("has public value", () => {
    expect(ListVisibilityType.public).toBe("public");
  });

  test("has private value", () => {
    expect(ListVisibilityType.private).toBe("private");
  });

  test("has self value", () => {
    expect(ListVisibilityType.self).toBe("self");
  });
});
