/**
 * Minimum-cost assignment of slots to distinct candidates (successive shortest paths).
 * `cost(slot, candidate)` returns undefined when the candidate cannot fill the slot.
 * Returns the chosen candidate index per slot, or undefined when not every slot can be filled.
 */
export function assignSlots(
  slotCount: number,
  candidateCount: number,
  cost: (slot: number, candidate: number) => number | undefined,
): number[] | undefined {
  const source = 0;
  const firstSlot = 1;
  const firstCandidate = firstSlot + slotCount;
  const sink = firstCandidate + candidateCount;
  type Edge = { to: number; reverse: number; capacity: number; cost: number };
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  const addEdge = (from: number, to: number, weight: number) => {
    graph[from].push({ to, reverse: graph[to].length, capacity: 1, cost: weight });
    graph[to].push({ to: from, reverse: graph[from].length - 1, capacity: 0, cost: -weight });
  };
  for (let slot = 0; slot < slotCount; slot++) {
    addEdge(source, firstSlot + slot, 0);
    for (let candidate = 0; candidate < candidateCount; candidate++) {
      const weight = cost(slot, candidate);
      if (weight !== undefined) {
        if (!Number.isFinite(weight)) throw new Error('Assignment cost must be finite');
        addEdge(firstSlot + slot, firstCandidate + candidate, weight);
      }
    }
  }
  for (let candidate = 0; candidate < candidateCount; candidate++) addEdge(firstCandidate + candidate, sink, 0);
  for (let flow = 0; flow < slotCount; flow++) {
    const distance = Array<number>(graph.length).fill(Infinity);
    const previousNode = Array<number>(graph.length).fill(-1);
    const previousEdge = Array<number>(graph.length).fill(-1);
    const inQueue = Array<boolean>(graph.length).fill(false);
    const queue = [source];
    distance[source] = 0;
    for (let head = 0; head < queue.length; head++) {
      const node = queue[head];
      inQueue[node] = false;
      graph[node].forEach((edge, index) => {
        const next = distance[node] + edge.cost;
        if (edge.capacity && next < distance[edge.to] - 1e-9) {
          distance[edge.to] = next;
          previousNode[edge.to] = node;
          previousEdge[edge.to] = index;
          if (!inQueue[edge.to]) {
            inQueue[edge.to] = true;
            queue.push(edge.to);
          }
        }
      });
    }
    if (!Number.isFinite(distance[sink])) return undefined;
    for (let node = sink; node !== source; node = previousNode[node]) {
      const edge = graph[previousNode[node]][previousEdge[node]];
      edge.capacity -= 1;
      graph[node][edge.reverse].capacity += 1;
    }
  }
  const result: number[] = [];
  for (let slot = 0; slot < slotCount; slot++) {
    const edge = graph[firstSlot + slot].find(item => item.to >= firstCandidate && item.to < sink && item.capacity === 0);
    if (!edge) return undefined;
    result.push(edge.to - firstCandidate);
  }
  return result;
}
