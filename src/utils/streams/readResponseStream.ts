export function readResponseStream(response: Response): ReadableStream<Uint8Array> {
  if (response.body) {
    return response.body;
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > 0) {
          controller.enqueue(bytes);
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
}
