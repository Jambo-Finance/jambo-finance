type SequencedMessage = { id: string; number: string };

/** Later pages replace matching IDs. Equal sequence numbers retain their insertion order. */
export function mergeMessages<T extends SequencedMessage>(...pages: (readonly T[])[]): T[] {
  const unique = new Map<string, T>();
  for (const page of pages) {
    for (const message of page) unique.set(message.id, message);
  }
  if (unique.size < 2) return [...unique.values()];
  const indexed = Array.from(unique.values(), message => ({ message, number: BigInt(message.number) }));
  indexed.sort((left, right) => left.number < right.number ? -1 : left.number > right.number ? 1 : 0);
  return indexed.map(({ message }) => message);
}

/** The cursor must stop at the first gap in the ordered history. */
export function contiguousMessageEnd(messages: readonly SequencedMessage[]): string {
  let last = BigInt(0);
  const step = BigInt(1);
  for (const message of messages) {
    const number = BigInt(message.number);
    if (number !== last + step) break;
    last = number;
  }
  return last.toString();
}
