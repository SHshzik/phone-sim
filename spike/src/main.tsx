import { createRoot } from "react-dom/client";
import { Phone } from "./App";
import { parseStory } from "./story";
import { openStorage } from "./platform/storage";
import { openSession } from "./session";
import demo from "./demo/story.json";

const root = createRoot(document.getElementById("root")!);
root.render(<p role="status">Загрузка демо…</p>);

async function start() {
  const files = import.meta.glob<string>("./demo/*.{png,gif}", {
    eager: true, query: "?url", import: "default",
  });
  const assets = Object.fromEntries(
    Object.entries(files).map(([path, url]) => [path.slice("./demo/".length), url]),
  );
  const story = parseStory(demo, new Set(Object.keys(assets)));
  const session = await openSession(story, await openStorage());
  root.render(<Phone session={session} story={story} assets={assets} />);
}

void start().catch((error: unknown) => root.render(<p role="alert">{String(error)}</p>));
