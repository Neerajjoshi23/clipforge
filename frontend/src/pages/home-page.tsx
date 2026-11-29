import { ArrowUpRight, FolderOpen, MessageSquareText, Plus, Scissors, Sparkles, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function HomePage({ hasProjects, onUpload }: { hasProjects: boolean; onUpload: () => void }) {
  return <div className="home">
    <div className="eyebrow">Your video workspace</div><h1>Great stories start<br />with <span>less.</span></h1>
    <p className="home-description">Upload a recording. Find the moments that don't belong.<br />Keep everything that does.</p>
    <section className="home-upload panel"><div className="upload-orbit"><Upload size={32} strokeWidth={1.5} /></div><h2>{hasProjects ? 'A new story is waiting.' : 'Bring your first recording.'}</h2><p>One MP4. Your original stays untouched.</p><Button size="lg" onClick={onUpload}><Plus size={17} />Upload a video <ArrowUpRight size={16} /></Button><span className="fine-print">Private upload · Original aspect ratio · MP4 up to 5 minutes and 40 MB</span></section>
    <div className="home-features">
      <article><MessageSquareText className="mint" /><span className="eyebrow">01 / Understand</span><h3>Every word, in context.</h3><p>A timestamped transcript that follows your video.</p></article>
      <article><Sparkles className="mint" /><span className="eyebrow">02 / Refine</span><h3>AI suggests. You decide.</h3><p>Review suggested cuts, adjust, and undo.</p></article>
      <article><Scissors className="coral" /><span className="eyebrow">03 / Make it yours</span><h3>Ready for the final cut.</h3><p>Save your edit and download the version you choose.</p></article>
    </div>
    {!hasProjects && <p className="fine-print home-hint"><FolderOpen size={14} /> Projects you create will appear in the sidebar.</p>}
  </div>
}
