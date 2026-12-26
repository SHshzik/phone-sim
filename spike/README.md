# T-001 · Phone Sim spike

Демо открывается на экране «Домой». В тестовом чате реплики появляются каждые 2,2 секунды. Кнопка «Следующая реплика» ускоряет показ. Переход на «Домой» и просмотр вложения приостанавливают выдачу сообщений. Последний шаг просит выбрать снимок или анимацию.

## Запуск готового AppImage на Fedora

Из корня репозитория:

```bash
app=histories/spike_0.1.0.AppImage
chmod +x "$app"
"./$app"
```

Если FUSE недоступен, запустите в режиме распаковки. Именно этим способом проверен AppImage на Fedora 44:

```bash
"./$app" --appimage-extract-and-run
```

Для запуска через FUSE при наличии `/dev/fuse` может понадобиться `sudo dnf install fuse-libs`. Пакет собран для x86_64 на Fedora 44. Совместимость с более ранними дистрибутивами отдельно не проверялась. [Руководство Tauri по AppImage](https://v2.tauri.app/distribute/appimage/)

## Сборка и разработка на Fedora

Для воспроизведения используйте Node.js 22.22.2, npm 10.9.7 и Rust/Cargo 1.98.1. Версии npm- и Rust-зависимостей закреплены в `package-lock.json` и `src-tauri/Cargo.lock`.

Если на рабочей Fedora отсутствует WebKitGTK SDK, установите его командой `sudo dnf install webkit2gtk4.1-devel`. DNF установит требуемые заголовки JavaScriptCoreGTK, libsoup и их зависимости. Для новой рабочей станции ниже приведён общий набор Tauri. Этому spike достаточно WebKitGTK SDK и уже имеющегося инструментария C/Rust. [Системные зависимости Tauri](https://v2.tauri.app/start/prerequisites/)

```bash
sudo dnf install webkit2gtk4.1-devel openssl-devel curl wget file \
  libappindicator-gtk3-devel librsvg2-devel libxdo-devel
sudo dnf group install "c-development"
```

Из корня репозитория:

```bash
cd spike
npm ci
npm run typecheck
npm test
npm run build
npm run tauri dev
```

Отдельная команда для AppImage:

```bash
npm run tauri build -- --bundles appimage -- --locked
```

Артефакт появится в `src-tauri/target/release/bundle/appimage/`. Для браузера служат `npm run dev` и `npm run preview` (после `npm run build`). В браузере адаптер хранит состояние в памяти открытой страницы. Нативное приложение хранит `progress.json` и `collection.json` в каталоге данных `dev.phonesim.spike` (на Linux обычно `~/.local/share/dev.phonesim.spike/`). Для чистого прогона на Linux можно задать временный каталог через `XDG_DATA_HOME="$(mktemp -d)"`.

## Проверка упакованной версии

1. На чистом запуске откройте чат и дождитесь первой реплики. Нажмите «Домой» и подождите дольше 2,2 секунды. При возвращении в чат должна быть видна та же реплика.
2. Ускорьте следующую реплику кнопкой и откройте PNG. Подождите дольше 2,2 секунды и закройте просмотр. Откройте GIF и убедитесь, что жёлтая точка меняет положение. Закройте просмотр кнопкой или клавишей Esc.
3. Дождитесь двух вариантов ответа. Закройте приложение, запустите заново и откройте чат. Варианты должны снова появиться. Выберите один, снова закройте и запустите приложение. Чат должен показать ранее выбранный результат.
4. Повторите с отключённой сетью. На Android дополнительно проверьте доступную портретную область, прокрутку, тап и возврат из фона. Для проверки прокрутки на ПК уменьшите высоту окна.

## Android · BLOCKED

В проверенной среде отсутствовали SDK, NDK и доступное устройство или эмулятор. Установите Android Studio в выбранный каталог и через SDK Manager добавьте Android SDK Platform, Platform-Tools, Build-Tools, Command-line Tools и NDK (Side by side). Используйте JDK из Android Studio. Путь к версии NDK выберите по списку установленных SDK. [Подготовка Android в Tauri](https://v2.tauri.app/start/prerequisites/#android)

```bash
export JAVA_HOME=/opt/android-studio/jbr
export ANDROID_HOME="$HOME/Android/Sdk"
ls "$ANDROID_HOME/ndk"
export NDK_HOME="$ANDROID_HOME/ndk/<установленная-версия>"
export PATH="$ANDROID_HOME/platform-tools:$PATH"
rustup target add aarch64-linux-android x86_64-linux-android
cd spike
npm ci
npm run tauri android init
npm run tauri android build -- --debug --apk --target aarch64
adb devices
find src-tauri/gen/android/app/build/outputs/apk -name '*.apk'
adb install -r /путь/к/собранному.apk
```

Для x86_64-эмулятора укажите `--target x86_64`. Запустите установленное приложение через список приложений на устройстве. `--debug` предназначен для локального тестирования без релизных ключей. [Сборка APK в Tauri](https://v2.tauri.app/distribute/google-play/)

## Windows · NOT RUN

На Windows x64 установите Visual Studio Build Tools с компонентом Desktop development with C++, WebView2 Runtime, Node.js и Rust с MSVC toolchain. В PowerShell из корня репозитория:

```powershell
cd spike
npm ci
npm run tauri build -- --bundles nsis -- --locked
Get-ChildItem src-tauri/target/release/bundle/nsis/*-setup.exe
```

Запустите локальный установщик и повторите проверку приложения, включая запуск без сети на машине с WebView2. [Подготовка Windows в Tauri](https://v2.tauri.app/start/prerequisites/#windows), [сборка Windows-установщика](https://v2.tauri.app/distribute/windows-installer/)
