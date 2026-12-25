export default defineNuxtConfig({
  modules: ['@nuxt/ui', '@comark/nuxt'],
  css: ['~/assets/css/main.css'],
  // Disable path-prefix on auto-imported components so files like
  // app/components/chat/NewsCard.vue are reachable as <NewsCard>, not
  // <ChatNewsCard>. Names are unique enough across our app.
  components: [
    { path: '~/components', pathPrefix: false },
  ],
  // Devtools floating button clutters the composer area — turn it off.
  devtools: { enabled: false },
  typescript: { strict: true },
  // @nuxt/ui bundles @nuxtjs/color-mode, which defaults to `system`. Left
  // unset it put `class="light"` on <html>, so every Nuxt UI surface rendered
  // its light palette underneath our hand-rolled --ink-* one — most visibly
  // the chat composer, whose `bg-default/75` came out white.
  //
  // `preference` is only a default: the module's pre-paint script reads the
  // stored key first, so anyone who already loaded the app has `system` cached
  // and would stay light forever. Moving to a fresh storageKey retires those
  // values. There is no theme switcher and main.css defines only a dark
  // palette, so nothing will ever write a different one.
  colorMode: { preference: 'dark', fallback: 'dark', storageKey: 'ai-trader-color-mode' },
  app: {
    head: {
      title: 'ai·trader',
      titleTemplate: '%s · copilot',
      meta: [
        { name: 'description', content: 'Trading copilot — moomoo data, AI chat, charts, news, portfolio.' },
        { name: 'theme-color', content: '#0d0f12' },
        // viewport-fit=cover is what makes env(safe-area-inset-*) resolve to
        // anything but 0 on notched phones; interactive-widget keeps the chat
        // composer above the soft keyboard instead of behind it.
        { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content' },
        // Installable web app: iOS only delivers Web Push to a site added to
        // the Home Screen, which these tags make open standalone.
        { name: 'apple-mobile-web-app-capable', content: 'yes' },
        { name: 'mobile-web-app-capable', content: 'yes' },
        { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' },
        { name: 'apple-mobile-web-app-title', content: 'ai·trader' },
      ],
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
        { rel: 'mask-icon', href: '/icon-mark.svg', color: '#d4a96a' },
        { rel: 'apple-touch-icon', sizes: '180x180', href: '/icon-180.png' },
        { rel: 'manifest', href: '/manifest.webmanifest' },
      ],
    },
  },
  runtimeConfig: {
    appPassword: '',
    sessionSecret: '',
    sessionCookieSecure: '',
    internalBearer: '',
    apiBaseUrl: 'http://api:8000',
    // Search keys are read directly from process.env in the chat layer;
    // model providers and their keys live in the database (Settings).
  },
  nitro: {
    experimental: { websocket: true, tasks: true },
    // The node server sends public files as they are on disk; build the .gz and .br copies once.
    compressPublicAssets: { gzip: true, brotli: true },
    // Bundled because Node re-reads drizzle's 177 KB package.json for each of its files at boot.
    externals: { inline: ['drizzle-orm'] },
    // Background jobs (server/tasks/**). Nitro's node server runs these on
    // croner inside the server process and never starts a task that is still
    // running; each job also records a heartbeat Settings shows.
    scheduledTasks: {
      '* * * * *': ['alerts:evaluate', 'reminders:dispatch', 'notify:send', 'briefs:run'],
      '*/5 * * * *': ['briefs:events'],
      '0 * * * *': ['portfolio:snapshot'],
      '25 * * * *': ['ideas:screen'],
      '30 22 * * *': ['calls:grade'],
    },
  },
})
