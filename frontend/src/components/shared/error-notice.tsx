import { motion } from 'motion/react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'

export function ErrorNotice({ message, retry }: { message: string; retry?: () => void }) {
  return <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.16 }}>
    <Alert variant="destructive" className="error-notice" role="alert">
      <AlertDescription>{message}{retry && <Button variant="outline" size="sm" onClick={retry}>Retry</Button>}</AlertDescription>
    </Alert>
  </motion.div>
}
