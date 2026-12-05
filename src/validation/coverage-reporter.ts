import type { TestEvent } from 'node:test/reporters';

/** Machine-readable native V8 coverage. No text-percentage scraping. */
export default async function* reporter(events: AsyncIterable<TestEvent>) {
  for await (const event of events) {
    if (event.type === 'test:coverage' || event.type === 'test:summary' || event.type === 'test:fail') {
      yield JSON.stringify(event, (_key, value: unknown) => value instanceof Error ? { name: value.name, message: value.message, stack: value.stack, cause: value.cause } : value) + '\n';
    }
  }
}
