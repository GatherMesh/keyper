/**
 * Add types (that are not auto-magically added by Quasar CLI already)
 * for your custom variables to avoid TypeScript errors, like dynamic
 * process.env variables or definitions in dotenv files configured ONLY
 * for the /quasar.config file itself.
 *
 * https://quasar.dev/quasar-cli-vite/handling-import-meta-env#type-inference
 *
 * @example
 * interface ImportMetaEnv {
 *   readonly MY_VAR: string;
 *   readonly MY_OTHER_VAR: string;
 * }
 */
interface ImportMetaEnv {
  readonly OTA?: string | number;
  readonly KEYPER_EMULATORS: boolean;
  readonly KEYPER_RUST: boolean;
  readonly KEYPER_STACK: boolean;
  readonly KEYPER_FIREBASE_APP_ID: string;
  readonly KEYPER_FIREBASE_BUCKET: string;
  readonly KEYPER_FIREBASE_API_KEY: string;
  readonly KEYPER_FIREBASE_PROJECT: string;
}
