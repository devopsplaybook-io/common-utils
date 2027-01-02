import { randomUUID } from "crypto";
import { ListVisibilityType } from "./ListVisibilityType";
import { ListWord } from "./ListWord";
import { ListType } from "./ListType";

export class List {
  public id: string;
  public name!: string;
  public type!: ListType;
  public userId!: string;
  public visibility!: ListVisibilityType;
  public words: ListWord[];
  public version: number;

  constructor() {
    this.id = randomUUID();
    this.words = [];
    this.version = 0;
  }
}
