import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createBrowserRouter, RouterProvider } from 'react-router-dom'
import { AuthProvider } from './components/auth/auth'
import { UserQueries } from './components/providers'
import '@/styles/index.css'
import App from '@/pages/workspace-page'

const router = createBrowserRouter([
  { path: '/', element: <App /> },
  { path: '/projects/:projectId', element: <App /> },
  { path: '*', element: <App /> },
])

document.documentElement.classList.add('dark')
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthProvider><UserQueries><RouterProvider router={router} /></UserQueries></AuthProvider>
  </StrictMode>,
)
