'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import posthog from 'posthog-js'
import { neonAuthClient } from '../lib/auth-client'
import type { AuthModalIntent } from './query-keys'

interface AuthContextValue {
  isAuthModalOpen: boolean
  setIsAuthModalOpen: (open: boolean) => void
  authModalIntent: AuthModalIntent
  openAuthModal: (intent?: AuthModalIntent) => void
  signOut: () => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient()
  const { data: sessionData } = neonAuthClient.useSession()
  const identifiedUserIdRef = useRef<string | null>(null)
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false)
  const [authModalIntent, setAuthModalIntent] = useState<AuthModalIntent>('account')

  const user = sessionData?.user
  const userId = typeof user?.id === 'string' ? user.id.trim() : ''

  useEffect(() => {
    if (!userId || identifiedUserIdRef.current === userId) return

    if (identifiedUserIdRef.current) {
      posthog.reset()
    }

    posthog.identify(userId, {
      email: user?.email,
      name: user?.name,
      role: user?.role,
    })
    identifiedUserIdRef.current = userId
  }, [user?.email, user?.name, user?.role, userId])

  const openAuthModal = useCallback((intent: AuthModalIntent = 'account') => {
    setAuthModalIntent(intent)
    setIsAuthModalOpen(true)
  }, [])

  const signOut = useCallback(async () => {
    if (identifiedUserIdRef.current) {
      posthog.reset()
      identifiedUserIdRef.current = null
    }

    try {
      await neonAuthClient.signOut().catch(() => {})
    } catch {}
    queryClient.removeQueries({ queryKey: ['storefront-orders'] })
    queryClient.removeQueries({ queryKey: ['storefront-billing-details'] })
    queryClient.removeQueries({ queryKey: ['storefront-cart'] })
    queryClient.removeQueries({ queryKey: ['storefront-wishlist'] })
  }, [queryClient])

  const value = useMemo(
    () => ({
      isAuthModalOpen,
      setIsAuthModalOpen,
      authModalIntent,
      openAuthModal,
      signOut,
    }),
    [isAuthModalOpen, authModalIntent, openAuthModal, signOut],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return ctx
}
