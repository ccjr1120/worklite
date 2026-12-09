import { createContext, useContext } from 'react';
import { Menu } from 'lucide-react';
import { Button } from '@/components/ui/button';

/** Opens the navigation drawer. Only provided on narrow screens, where pages host the button in their own header. */
export const MobileNavigationContext = createContext<(() => void) | null>(null);

export function MobileNavigationButton() {
  const open = useContext(MobileNavigationContext);
  if (!open) return null;
  return <Button type="button" variant="ghost" size="icon-compact" aria-label="打开导航" onClick={open}><Menu className="size-4" /></Button>;
}
