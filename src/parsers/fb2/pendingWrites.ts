// SAX callbacks are synchronous. Observe failures immediately and wait for
// every started transaction before allowing the caller to discard a stage.
export class PendingWrites {
  private jobs: Promise<void>[] = [];
  private failure?: { reason: unknown };

  add(job: Promise<void>) {
    this.jobs.push(
      job.catch((reason) => {
        this.failure ??= { reason };
      })
    );
  }

  async drain() {
    if (this.jobs.length) await Promise.all(this.jobs.splice(0));
    if (this.failure) throw this.failure.reason;
  }
}
