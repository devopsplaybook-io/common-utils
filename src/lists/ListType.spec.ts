import { ListType } from "./ListType";

describe("ListType", () => {
  test("has user value", () => {
    expect(ListType.user).toBe("user");
  });

  test("has reference value", () => {
    expect(ListType.reference).toBe("reference");
  });
});
