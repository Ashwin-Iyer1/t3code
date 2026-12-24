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
    if (!Ref.getUnsafe(desktopState.quitting)) runFork(open);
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
  yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));

  const configure = Effect.fn("desktop.closeToTray.configure")(
    (enabled: boolean) =>
      Effect.try({
        try: () => {
          // Destroying the icon forgets where the user dragged it, so quitting must leave it alone.
          if (Ref.getUnsafe(desktopState.quitting)) return;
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
          if (!mac) icon.on("click", openWindow);
          tray = icon;
        },
        catch: (cause) => new TrayIconError({ cause }),
      }),
    Effect.catch((error) => logWarning(error.message, { cause: error.cause })),
  );

  return CloseToTray.of({
    configure,
    attach: Effect.fn("desktop.closeToTray.attach")(function* ({ window, popouts, open: reveal }) {
      open = reveal;
      window.on("closed", () => {
        if (open === reveal) open = Effect.void;
      });
      const settings = yield* clientSettings.get.pipe(Effect.catch(() => Effect.succeedNone));
      yield* configure(Option.isSome(settings) && settings.value.closeToTray);

      const hidden = new Set<Electron.BrowserWindow>();
      const hide = Effect.gen(function* () {
        if (mac) {
          yield* Effect.forEach([window, ...popouts.values()], leaveFullScreen, {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (!tray || Ref.getUnsafe(desktopState.quitting) || window.isDestroyed()) return;
        window.hide();
        for (const popout of popouts.values()) {
          if (popout.isDestroyed()) continue;
          hidden.add(popout);
          popout.hide();
        }
        if (mac) Electron.app.setActivationPolicy("accessory");
      });
      window.on("close", (event) => {
        if (!tray || Ref.getUnsafe(desktopState.quitting)) return;
        event.preventDefault();
        runFork(hide);
      });

      const restorePopouts = () => {
        if (hidden.size === 0 || window.isDestroyed() || !window.isVisible()) return;
        for (const popout of hidden) {
          if (!popout.isDestroyed()) popout.showInactive();
        }
        hidden.clear();
        window.moveTop();
      };
      window.on("show", () => {
        if (window.isVisible() && Electron.app.dock?.isVisible() === false) {
          void Electron.app.dock.show();
        }
        restorePopouts();
      });
      // macOS can coalesce the show event when a hidden window returns immediately.
      window.on("focus", restorePopouts);
    }),
  });
});

export const layer = Layer.effect(CloseToTray, make);
