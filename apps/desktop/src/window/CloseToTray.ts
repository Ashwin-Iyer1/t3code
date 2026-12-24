import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { hideWindowsWindow } from "../electron/WindowsForeground.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";

const MAC_TRAY_GUID = "71ba75dd-af43-41fd-bf01-985961a14fe7";
const { logWarning } = makeComponentLogger("desktop-close-to-tray");

class TrayIconError extends Schema.TaggedError<TrayIconError>()("TrayIconError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not create the tray icon.";
  }
}

export class CloseToTray extends Context.Service<
  CloseToTray,
  {
    readonly configure: (enabled: boolean) => Effect.Effect<void>;
    readonly attach: (input: {
      readonly window: Electron.BrowserWindow;
      readonly popouts: ReadonlyMap<string, Electron.BrowserWindow>;
      readonly open: Effect.Effect<void>;
    }) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/CloseToTray") {}

// macOS ignores hide() until the full-screen Space has closed.
const leaveFullScreen = Effect.fn("desktop.closeToTray.leaveFullScreen")(function* (
  window: Electron.BrowserWindow,
) {
  if (window.isDestroyed() || !window.isFullScreen()) return;
  yield* Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void);
    window.once("leave-full-screen", done);
    window.setFullScreen(false);
    return Effect.sync(() => window.removeListener("leave-full-screen", done));
  }).pipe(Effect.timeoutOption("3 seconds"));
});

// Chromium on Windows can mark a page hidden just after its window returns, which freezes it.
const keepPageAwake = Effect.fn("desktop.closeToTray.keepPageAwake")(function* (
  window: Electron.BrowserWindow,
) {
  yield* Effect.sleep("100 millis");
  if (!window.isDestroyed() && window.isVisible() && !window.isMinimized()) window.showInactive();
});

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const mac = environment.platform === "darwin";
  if (!mac && environment.platform !== "win32") {
    const noop = Effect.fn("desktop.closeToTray.unsupported")(() => Effect.void);
    return CloseToTray.of({ configure: noop, attach: noop });
  }

  const desktopState = yield* DesktopState.DesktopState;
  const assets = yield* DesktopAssets.DesktopAssets;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const iconPath = mac
    ? yield* assets
        .resolveResourcePath("trayTemplate.png")
        .pipe(Effect.orElseSucceed(() => Option.none<string>()))
    : (yield* assets.iconPaths).ico;
  let tray: Electron.Tray | undefined;
  let open = Effect.void;

  const openWindow = () => {
    runFork(open);
  };
  const buildMenu = () =>
    Electron.Menu.buildFromTemplate([
      { label: m(msg`Open ${{ appName: environment.displayName }}`), click: openWindow },
      {
        label: m(msg`Quit ${{ appName: environment.displayName }}`),
        click: () => Electron.app.quit(),
      },
    ]);
  const unsubscribe = onLocaleChange(() => tray?.setContextMenu(buildMenu()));
  // The icon stays until the app exits: destroying it forgets where the user dragged it.
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

  const configure = Effect.fn("desktop.closeToTray.configure")(
    (enabled: boolean) =>
      Effect.try({
        try: () => {
          if (!enabled) {
            tray?.destroy();
            tray = undefined;
            return;
          }
          if (tray) return;
          const path = Option.getOrThrow(iconPath);
          // Windows rejects even an explicit undefined GUID.
          const icon = mac ? new Electron.Tray(path, MAC_TRAY_GUID) : new Electron.Tray(path);
          icon.setToolTip(environment.displayName);
          icon.setContextMenu(buildMenu());
          if (!mac) {
            icon.on("click", openWindow);
            // Windows reports a second click within the double-click time only as this event.
            icon.on("double-click", openWindow);
          }
          tray = icon;
        },
        catch: (cause) => new TrayIconError({ cause }),
      }),
    Effect.catch((error) => logWarning(error.message, { cause: error.cause })),
  );

  return CloseToTray.of({
    configure,
    attach: Effect.fn("desktop.closeToTray.attach")(function* (input) {
      const { window, popouts } = input;
      open = input.open;
      const settings = yield* clientSettings.get.pipe(Effect.catch(() => Effect.succeedNone));
      yield* configure(Option.isSome(settings) && settings.value.closeToTray);

      const hidden = new Set<Electron.BrowserWindow>();
      const hideWindow = Effect.fn("desktop.closeToTray.hideWindow")(function* (
        target: Electron.BrowserWindow,
      ) {
        if (!mac) {
          yield* Effect.promise(() =>
            hideWindowsWindow(target.getNativeWindowHandle()).catch(() => undefined),
          );
          if (target.isDestroyed()) return;
          target.once("show", () => {
            runFork(keepPageAwake(target));
          });
        }
        target.hide();
      });
      const hide = Effect.gen(function* () {
        if (mac) {
          yield* Effect.forEach([window, ...popouts.values()], leaveFullScreen, {
            concurrency: "unbounded",
            discard: true,
          });
        } else if (window.isMinimized()) {
          // The taskbar activates a minimized window just after closing it from its menu.
          yield* Effect.sleep("100 millis");
        }
        if (!tray || Ref.getUnsafe(desktopState.quitting) || window.isDestroyed()) return;
        yield* hideWindow(window);
        for (const popout of popouts.values()) {
          // A minimized pop-out is already out of the way, and showing it later would restore it.
          if (popout.isDestroyed() || popout.isMinimized()) continue;
          yield* hideWindow(popout);
          hidden.add(popout);
        }
        if (mac) Electron.app.setActivationPolicy("accessory");
      });
      window.on("close", (event) => {
        if (!tray || Ref.getUnsafe(desktopState.quitting)) return;
        event.preventDefault();
        runFork(hide);
      });

      const restore = () => {
        if (window.isDestroyed() || !window.isVisible()) return;
        if (Electron.app.dock?.isVisible() === false) void Electron.app.dock.show();
        if (hidden.size === 0) return;
        for (const popout of hidden) {
          if (popout.isDestroyed() || popout.isMinimized()) continue;
          popout.showInactive();
          // Windows shows it behind the app that was used in the meantime.
          popout.moveTop();
        }
        hidden.clear();
        window.moveTop();
      };
      window.on("show", restore);
      // macOS sends no show event when a hidden window returns at once.
      window.on("focus", restore);
    }),
  });
});

export const layer = Layer.effect(CloseToTray, make);
