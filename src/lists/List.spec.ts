import { List } from "./List";
import { ListType } from "./ListType";
import { ListVisibilityType } from "./ListVisibilityType";

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("List", () => {
  test("creates with generated id, empty words and version 0", () => {
    const list = new List();
    expect(list.id).toMatch(UUID_V4_RE);
    expect(list.words).toEqual([]);
    expect(list.version).toBe(0);
  });

  test("generates a distinct id per instance", () => {
    expect(new List().id).not.toBe(new List().id);
  });

  test("can set all properties", () => {
    const list = new List();
    list.name = "My List";
    list.type = ListType.user;
    list.userId = "user-1";
    list.visibility = ListVisibilityType.private;

    expect(list.name).toBe("My List");
    expect(list.type).toBe("user");
    expect(list.userId).toBe("user-1");
    expect(list.visibility).toBe("private");
  });

  test("default type and visibility are undefined", () => {
    const list = new List();
    expect(list.type).toBeUndefined();
    expect(list.visibility).toBeUndefined();
  });
});
