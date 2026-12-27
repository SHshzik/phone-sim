import { createRoot } from "react-dom/client";
import { GamePhone } from "./GamePhone.tsx";
import { GamePackageValidationError } from "./game-package-validation.ts";
import { loadBundledGame } from "./platform/bundled-game.ts";

const root = createRoot(document.getElementById("root")!);
root.render(<main className="phone"><p role="status">Загрузка игры…</p></main>);

void loadBundledGame()
  .then(({ game }) => root.render(<GamePhone game={game} />))
  .catch((error: unknown) => {
    const details = error instanceof GamePackageValidationError
      ? error.errors.map(({ message }) => message)
      : [error instanceof Error ? error.message : String(error)];
    root.render(
      <main className="phone game-phone">
        <header><h1>Не удалось загрузить игру</h1></header>
        <section className="messages" role="alert">
          {details.map((detail, index) => <p key={index} className="error">{detail}</p>)}
        </section>
      </main>,
    );
  });
