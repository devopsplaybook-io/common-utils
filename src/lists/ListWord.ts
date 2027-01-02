import { randomUUID } from "crypto";

export class ListWord {
  public id: string;
  public chineseSimplified!: string;
  public chineseTraditional!: string;
  public pinyin!: string;

  constructor() {
    this.id = randomUUID();
  }
}
