type Option = { id: string; label: string; result: string };
type Message = { id: string; type: "message"; text: string; media?: string };
type Choice = { id: string; type: "choice"; options: Option[] };
export type Story = { gameId: string; steps: (Message | Choice)[] };
export type Progress = {
  version: 1;
  gameId: string;
  cursor: number;
  shown: string[];
  waiting: string | null;
  answer: string | null;
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

function required(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path}: требуется непустая строка`);
  return value;
}

export function parseStory(input: unknown, assets: ReadonlySet<string>): Story {
  const { version, gameId, steps } = record(input);
  if (version !== 1 || !Array.isArray(steps) || steps.length === 0) {
    throw new Error("Сценарий: требуется версия 1 и непустой массив steps");
  }
  const ids = new Set<string>();
  return {
    gameId: required(gameId, "gameId"),
    steps: steps.map((raw: unknown, index): Message | Choice => {
      const row = record(raw);
      const path = `steps[${index}]`;
      const id = required(row.id, `${path}.id`);
      if (ids.has(id)) throw new Error(`${path}: повтор ID «${id}»`);
      ids.add(id);
      if (row.type === "message") {
        const text = required(row.text, `${path}.text`);
        if (row.media === undefined) return { id, type: "message", text };
        const media = required(row.media, `${path}.media`);
        if (!assets.has(media)) throw new Error(`${path}: ресурс «${media}» не найден`);
        return { id, type: "message", text, media };
      }
      if (row.type !== "choice") throw new Error(`${path}: неизвестный тип шага`);
      if (index !== steps.length - 1 || !Array.isArray(row.options) || row.options.length !== 2) {
        throw new Error(`${path}: ожидается завершающий выбор из двух вариантов`);
      }
      const options = row.options.map((rawOption: unknown, i): Option => {
        const option = record(rawOption);
        const prefix = `${path}.options[${i}]`;
        return {
          id: required(option.id, `${prefix}.id`),
          label: required(option.label, `${prefix}.label`),
          result: required(option.result, `${prefix}.result`),
        };
      });
      if (options[0].id === options[1].id) throw new Error(`${path}: повтор ID варианта`);
      return { id, type: "choice", options };
    }),
  };
}

export function initialProgress(story: Story): Progress {
  const first = story.steps[0];
  return { version: 1, gameId: story.gameId, cursor: 0, shown: [], waiting: first.type === "choice" ? first.id : null, answer: null };
}

export function advance(story: Story, progress: Progress): Progress {
  const step = story.steps[progress.cursor];
  if (step?.type !== "message") return progress;
  const cursor = progress.cursor + 1;
  const next = story.steps[cursor];
  return { ...progress, cursor, shown: [...progress.shown, step.id], waiting: next?.type === "choice" ? next.id : null };
}

export function choose(story: Story, progress: Progress, id: string): Progress {
  const step = story.steps[progress.cursor];
  if (step?.type !== "choice" || progress.waiting !== step.id) return progress;
  const option = step.options.find((item) => item.id === id);
  return option ? { ...progress, cursor: progress.cursor + 1, waiting: null, answer: option.id } : progress;
}

export function restore(story: Story, raw: unknown): Progress {
  const saved = record(raw);
  if (saved.version === 1 && saved.gameId === story.gameId &&
      typeof saved.cursor === "number" && Number.isInteger(saved.cursor) &&
      saved.cursor >= 0 && saved.cursor <= story.steps.length) {
    let candidate = initialProgress(story);
    while (candidate.cursor < saved.cursor) {
      const next = candidate.waiting && typeof saved.answer === "string"
        ? choose(story, candidate, saved.answer)
        : advance(story, candidate);
      if (next === candidate) break;
      candidate = next;
    }
    const shown = saved.shown;
    if (candidate.cursor === saved.cursor && candidate.waiting === saved.waiting &&
        candidate.answer === saved.answer && Array.isArray(shown) &&
        shown.length === candidate.shown.length && candidate.shown.every((id, i) => shown[i] === id)) {
      return candidate;
    }
  }
  throw new Error("Автосохранение повреждено или несовместимо с демо-сценарием");
}
