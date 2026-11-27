/** Clock that tests, `simulate` and the demo can move forward to trigger dunning steps. */
export class ManualClock {
  private t: number;
  constructor(start: Date = new Date()) {
    this.t = start.getTime();
  }
  now = (): Date => new Date(this.t);
  unix = (): number => Math.floor(this.t / 1000);
  advanceDays(days: number): void {
    this.t += days * 86_400_000;
  }
  advanceMs(ms: number): void {
    this.t += ms;
  }
}
