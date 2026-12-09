import { render } from 'preact'
import './styles/tokens.css'
import './styles/base.css'
import './styles/app.css'
import './styles/canvas.css'
import './state/canvasRoom'
import { App } from './ui/App'

const root = document.getElementById('app')
if (!root) throw new Error('Missing #app root')
render(<App />, root)
