import { render } from 'preact'
import './styles/tokens.css'
import './styles/base.css'
import './styles/app.css'
import './styles/canvas.css'
import './styles/call.css'
import './styles/chat.css'
import './state/canvasRoom'
import './state/voice'
import './state/people'
import './state/notices'
import './state/chat'
import { initJoin } from './state/join'
import { initTheme } from './state/theme'
import { App } from './ui/App'

const root = document.getElementById('app')
if (!root) throw new Error('Missing #app root')
initTheme()
initJoin()
render(<App />, root)
