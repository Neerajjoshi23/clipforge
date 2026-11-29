import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useAuth } from '@/hooks/auth-context'
import { Toaster } from '@/components/ui/sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { MotionConfig } from 'motion/react'
import { toast } from 'sonner'

export function UserQueries({ children }: { children: ReactNode }) {
  const { session } = useAuth()
  return <QueryScope key={session?.user.id ?? 'anonymous'}>{children}</QueryScope>
}
function QueryScope({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({
    defaultOptions: { queries: { staleTime: 10000, gcTime: 5 * 60 * 1000, retry: 1, refetchOnWindowFocus: true } },
  }))
  useEffect(() => () => { void client.cancelQueries(); client.clear(); toast.dismiss() }, [client])
  return <QueryClientProvider client={client}><MotionConfig reducedMotion="user"><TooltipProvider>{children}</TooltipProvider></MotionConfig><Toaster theme="dark" richColors closeButton position="bottom-right" duration={4000} /></QueryClientProvider>
}
