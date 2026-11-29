import { useEffect, useState } from 'react'
import type { ReactNode, FormEvent } from 'react'
import type { Session } from '@supabase/supabase-js'
import { Film, ArrowRight, ShieldCheck } from 'lucide-react'
import { errorMessage, supabase } from '@/lib/api'
import { AuthContext } from '@/lib/auth-context'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { toast } from 'sonner'

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(Boolean(supabase))
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!supabase) return
    let active = true
    let authEventReceived = false
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, next) => {
      authEventReceived = true
      if (active) { setSession(next); setLoading(false) }
    })
    supabase.auth.getSession().then(({ data, error: authError }) => {
      if (!active) return
      if (authError) setError(errorMessage(authError))
      else if (!authEventReceived) setSession(data.session)
      setLoading(false)
    }, cause => { if (active) { setError(errorMessage(cause)); setLoading(false) } })
    return () => { active = false; subscription.unsubscribe() }
  }, [])
  return <AuthContext.Provider value={{ session, loading, error }}>{children}</AuthContext.Provider>
}
export function AuthScreen() {
  const [mode, setMode] = useState('signin')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!supabase) return
    const form = new FormData(event.currentTarget)
    const email = String(form.get('email')).trim()
    const password = String(form.get('password'))
    setBusy(true); setError(null); setFeedback(null)
    try {
      if (mode === 'signin') {
        const result = await supabase.auth.signInWithPassword({ email, password })
        if (result.error) throw result.error
      } else {
        const result = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: window.location.origin } })
        if (result.error) throw result.error
        if (!result.data.session) setFeedback('Check your inbox to confirm your email, then return here to sign in.')
      }
    } catch (cause) { const message = errorMessage(cause); setError(message); toast.error(message) } finally { setBusy(false) }
  }
  return <main className="auth-page">
    <section className="auth-story">
      <div className="brand"><span className="brand-mark"><Film size={22} /></span>ClipForge<span className="brand-tag">STUDIO</span></div>
      <BadgeLine />
      <h1>Less noise.<br /><span>More story.</span></h1>
      <p>Turn your recording into a sharper story. Review AI-suggested cuts, keep what matters, and make every second count.</p>
      <div className="story-steps"><span>01 / Upload a video</span><span>02 / Review your cuts</span><span>03 / Download your edit</span></div>
      <div className="privacy"><ShieldCheck size={17} /> Private projects. Original always preserved.</div>
    </section>
    <section className="auth-form panel">
      <h2>Your next edit starts here.</h2><p className="muted">Sign in to your private creative workspace.</p>
      <Tabs value={mode} onValueChange={v => { setMode(v); setError(null); setFeedback(null) }}>
        <TabsList className="w-full"><TabsTrigger value="signin">Sign in</TabsTrigger><TabsTrigger value="signup">Create account</TabsTrigger></TabsList>
      </Tabs>
      <form onSubmit={submit}>
        <div className="field"><Label htmlFor="email">Email</Label><Input id="email" name="email" type="email" autoComplete="email" placeholder="you@example.com" required /></div>
        <div className="field"><Label htmlFor="password">Password</Label><Input id="password" name="password" type="password" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} minLength={mode === 'signup' ? 8 : undefined} required /></div>
        {error && <ErrorNotice message={error} />}
        {feedback && <Alert><AlertDescription>{feedback}</AlertDescription></Alert>}
        <Button className="w-full" disabled={busy} type="submit">{busy ? 'Connecting...' : mode === 'signin' ? 'Enter workspace' : 'Create account'}<ArrowRight size={16} /></Button>
      </form>
    </section>
  </main>
}
function BadgeLine() { return <div className="eyebrow">AI-ASSISTED VIDEO EDITING / V1</div> }
export function ErrorNotice({ message, retry }: { message: string; retry?: () => void }) {
  return <Alert variant="destructive" className="error-notice" role="alert">
    <AlertDescription>{message}{retry && <Button variant="outline" size="sm" onClick={retry}>Retry</Button>}</AlertDescription>
  </Alert>
}
