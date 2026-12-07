/** A request the engine refuses; apply turns it into an OpError. */
export class InlineRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InlineRefused";
  }
}
