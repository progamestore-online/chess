export class DurableObject {
  protected ctx: DurableObjectState
  constructor(ctx: DurableObjectState) { this.ctx = ctx }
}
