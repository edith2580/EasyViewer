import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import './assets/main.css'
import { loadLanguageFiles } from './i18n'
import { listLanguageFiles } from './services/platform/languageService'

// Language files from the app folder and the user folder (en/ko are built in and work at once).
void loadLanguageFiles(listLanguageFiles)

const app = createApp(App)
app.use(createPinia())
app.use(router)
app.mount('#app')

