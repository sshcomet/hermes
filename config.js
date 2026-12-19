/**
 * Hermes Developer Portal — Firebase Web Configuration
 *
 * Replace the empty strings below with your Firebase Web App config from:
 * Firebase Console -> Project settings -> Your apps -> Web app (</>).
 *
 * Note: Firebase Web API keys identify your project publicly; real security is
 * enforced by firestore.rules (isAdmin() check on teamkelp@proton.me or /admins/{uid}).
 *
 * Don't want to commit values here? Leave them empty and paste your config
 * directly on the Hermes setup screen (saved in browser localStorage), or set
 * the GitHub repository secret `HERMES_FIREBASE_CONFIG_JSON` for Pages builds.
 */
window.HERMES_CONFIG = {
  // Required Firebase Web SDK config
  firebase: {
    apiKey: "",
    authDomain: "",
    projectId: "",
    storageBucket: "",
    messagingSenderId: "",
    appId: "",
  },

  // Matches app/src/main/res/values/firebase_applet_config.xml
  databaseId: "(default)",

  // Bootstrapped primary admin email (must match firestore.rules)
  primaryDeveloperEmail: "teamkelp@proton.me",

  // App branding shown in sidebar / preview
  appName: "Comet",
};
