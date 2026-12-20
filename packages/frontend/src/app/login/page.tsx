'use client';

import { Suspense, useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ApiError, auth, license, recentSignIn, server, social, sso, users, type SocialProviderButton, type SsoProviderButton, recoveryCodes as recoveryApi } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { useToast } from '@/components/toast';
import { buildEnterpriseContactUrl, directoryListingsFor } from '@/lib/marketing';
import { LogoIcon } from '@/components/logo-icon';
import { LanguageSwitcher } from '@/components/language-switcher';
import { ProviderMark } from '@/components/provider-mark';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { useTrustStats } from '@/lib/trust-stats';
import { TrustLine, TrustPanel } from '@/components/auth-trust';
import { safeRedirect } from '@/lib/safe-redirect';
import { startTrialPath } from '@/lib/checkout-source';
import { captureSignupAttribution, clearSignupAttribution, getSignupAttribution } from '@/lib/attribution';
import { pushSignUpVerified } from '@/lib/conversion';
import { signUpClientName } from '@/lib/pending-authorization';
import { takeInviteEmailCodeSession } from '@/lib/invite-email-code';
import { useTurnstile } from '@/lib/use-turnstile';
import {
  cardTrialEligible,
  clearAuthorizationReturn,
  parsePlanIntent,
  purchaseDestination,
  readCardTrialPrompt,
  savePlanIntent,
  parsePromoCode,
  savePromoCode,
  writeCardTrialPrompt,
} from '@/lib/card-trial';

type SetupStep = 'auth' | 'verify-email' | 'check-inbox' | 'license-choice' | 'license-email-sent' | 'license-key' | 'trial-activated';

/** Small AnythingMCP brand mark for the top of pre-auth cards. */
function BrandMark() {
  return (
    <div className="flex items-center justify-center gap-2">
      <span className="flex h-[30px] w-[30px] items-center justify-center rounded-[8px] bg-[var(--brand-tint)] text-[var(--brand)]">
        <LogoIcon size={20} />
      </span>
      <span className="text-base font-semibold text-[var(--text)]">
        Anything<span className="text-[var(--brand)]">MCP</span>
      </span>
    </div>
  );
}

const inputClass =
  'w-full h-10 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)] ' +
  'placeholder:text-[var(--text-3)] outline-none transition-colors ' +
  'focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand-ring)]';

/** Every step but the Cloud sign-up: one centred card. */
const singleColumn = 'mx-auto flex min-h-dvh w-full max-w-[26rem] flex-col justify-center px-4 py-8';

const alertDanger =
  'mb-4 rounded-[9px] px-3 py-2.5 text-sm bg-[var(--t-danger-bg)] text-[var(--t-danger-fg)]';
const alertSuccess =
  'mb-4 rounded-[9px] px-3 py-2.5 text-sm bg-[var(--t-success-bg)] text-[var(--t-success-fg)]';

function LoginForm() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [isRegister, setIsRegister] = useState(false);
  const [name, setName] = useState('');
  const [setupStep, setSetupStep] = useState<SetupStep>('auth');
  const [licenseKey, setLicenseKey] = useState('');
  const [authToken, setAuthToken] = useState('');
  const [userEmail, setUserEmail] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [isFirstUserFlag, setIsFirstUserFlag] = useState(false);
  const [storedUser, setStoredUser] = useState<any>(null);
  const [resendMessage, setResendMessage] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  // "I opened the link in the email" is being checked.
  const [checkingLink, setCheckingLink] = useState(false);
  // Cloud: the code step was reached from an accepted invitation. The
  // account joins an existing workspace, so no trial step follows.
  const [joinedByInvite, setJoinedByInvite] = useState(false);
  const [registrationEnabled, setRegistrationEnabled] = useState(false);
  // Cloudflare Turnstile, only when the server has it on (server info).
  const [turnstileSiteKey, setTurnstileSiteKey] = useState<string | null>(null);
  const turnstile = useTurnstile(turnstileSiteKey);
  // No account exists yet: this sign-up is the instance's first-user setup.
  const [firstUserSetup, setFirstUserSetup] = useState(false);
  const [isCloudMode, setIsCloudMode] = useState(false);
  const [infoLoaded, setInfoLoaded] = useState(false);
  const [trialDaysLeft, setTrialDaysLeft] = useState(0);
  // What the trial actually grants, read from the licence once it exists, so
  // this card cannot drift from the plan (it said "2 connectors" after the
  // trial moved to 5).
  const [trialLimits, setTrialLimits] = useState<{ connectors: number; servers: number; users: number } | null>(null);
  useEffect(() => {
    if (setupStep !== 'trial-activated' || !authToken) return;
    license
      .getStatus(authToken)
      .then((st) => {
        const f = st?.features ?? {};
        if (typeof f.maxConnectors === 'number' && typeof f.maxMcpServers === 'number') {
          setTrialLimits({ connectors: f.maxConnectors, servers: f.maxMcpServers, users: f.maxUsers ?? 1 });
        }
      })
      .catch(() => {});
  }, [setupStep, authToken]);
  const router = useRouter();
  const searchParams = useSearchParams();
  const { login, token: sessionToken, user: sessionUser, isLoading: sessionLoading } = useAuth();
  const toast = useToast();
  const t = useTranslations('signIn');
  const tSignUp = useTranslations('signUp');
  const tPlan = useTranslations('planHandoff');
  const tVerify = useTranslations('verifyCode');
  const tInbox = useTranslations('checkInbox');
  const tTrial = useTranslations('trialActivated');
  const tLicense = useTranslations('licenseSetup');
  const strong = (chunks: React.ReactNode) => <strong className="text-[var(--text)]">{chunks}</strong>;
  const brand = (chunks: React.ReactNode) => <span className="text-[var(--brand)]">{chunks}</span>;

  const redirectTo = safeRedirect(searchParams.get('redirect'));
  // Back into an AI client's pending authorization (/auth/login, served by the
  // backend): someone who came from "Connect" in Claude and had to create an
  // account first. Not a Next route, so it needs a full navigation.
  const returningToAuthorization = redirectTo.startsWith('/auth/');
  // The AI client being connected, as the authorization page recognised it:
  // 'claude', 'chatgpt', 'muse' or 'other'. It picks the directory badges as
  // the authorization page does: Claude's listing for Claude, ChatGPT's for
  // ChatGPT, none for Muse, both for anyone else (or no client at all).
  const directoryListings = directoryListingsFor(searchParams.get('client'));
  // The same client by name, for "finish connecting Claude"; null for a
  // client the page does not know, which reads "your AI assistant".
  const authorizationClient = signUpClientName(searchParams.get('client'));
  // A full page load, not router.push: the client router may still hold the
  // proxy's redirect to /login for the target, kept from a visit while signed
  // out (an expired session, a link opened before signing in). router.push
  // reused it after a successful sign-in and stayed on this page, without a
  // request to the server, until the visitor reloaded.
  const goTo = (target: string) => {
    if (target.startsWith('/auth/')) {
      // The way back is being followed: a return kept for the card-trial
      // detour must not send anyone there a second time.
      clearAuthorizationReturn();
    }
    window.location.assign(target);
  };
  const emailVerifiedParam = searchParams.get('emailVerified');
  const verifyParam = searchParams.get('verify');
  const modeParam = searchParams.get('mode'); // 'register' or 'login'
  const ssoCode = searchParams.get('sso');
  const socialCode = searchParams.get('social');
  // `?continueWith=google`: the AI client's consent page links here after a
  // sign-in there with that provider, which left this browser without a
  // dashboard session. Signing in again with it is one redirect, not a form.
  const continueWith = searchParams.get('continueWith');
  const errorParam = searchParams.get('error');
  const planParam = searchParams.get('plan');
  const periodParam = searchParams.get('period');
  const promoParam = searchParams.get('promo');
  const [ssoProviders, setSsoProviders] = useState<SsoProviderButton[]>([]);
  const [ssoExchanging, setSsoExchanging] = useState(Boolean(ssoCode || socialCode || continueWith));
  const [socialProviders, setSocialProviders] = useState<SocialProviderButton[]>([]);
  const [socialStarting, setSocialStarting] = useState<string | null>(null);
  // Sign-up with social providers on offer: the email form stays folded
  // behind "Continue with email" so the page leads with the one-click options.
  const [emailFormOpen, setEmailFormOpen] = useState(false);
    // A plan button on the pricing page (`?plan=cloud_starter`): a sign-up for
  // a visitor, a purchase for someone who already has a workspace.
  const hasPlanIntent = parsePlanIntent(planParam, periodParam) !== null;
  // Set while a signed-in visitor is being sent on to buy, instead of the form.
  const [handingOff, setHandingOff] = useState(false);
  // The session found on arrival is looked at once. One this form creates
  // later (a sign-up, a sign-in) is not: those flows decide for themselves.
  const arrivalChecked = useRef(false);

  useEffect(() => {
    server.info().then((info) => {
      setRegistrationEnabled(info.registrationEnabled);
      setTurnstileSiteKey(info.turnstileSiteKey ?? null);
      setIsCloudMode(info.deploymentMode === 'cloud');
      // Empty in cloud by design — see the comment on the backend endpoint.
      setSsoProviders(info.ssoProviders ?? []);
      setSocialProviders(info.socialProviders ?? []);
      setFirstUserSetup(!info.hasUsers);
      if (!info.hasUsers) {
        setIsRegister(true);
      } else if (modeParam === 'register' && info.registrationEnabled) {
        setIsRegister(true);
      } else if (modeParam === 'login') {
        setIsRegister(false);
      }
    }).catch(() => {}).finally(() => setInfoLoaded(true));
  }, [modeParam]);

  // Live trust numbers for the panel and the line under the card. Hidden
  // when the endpoint is unavailable.
  const trustStats = useTrustStats(infoLoaded);

  // Cloud only: note where this visitor came from, for the sign-up to carry.
  // Self-hosted instances record nothing.
  useEffect(() => {
    if (isCloudMode) captureSignupAttribution();
  }, [isCloudMode]);

  // Cloud only: the pricing page opens sign-up with the plan the visitor
  // picked (`?plan=cloud_team&period=yearly`). Kept in localStorage so it
  // survives email verification, which may happen days later in another tab,
  // and preselects that plan on the card-trial offer.
  useEffect(() => {
    if (!isCloudMode) return;
    const intent = parsePlanIntent(planParam, periodParam);
    if (intent) savePlanIntent(intent);
    // A promotion code from the pricing page (promo bar) rides along so the
    // card trial's checkout applies it.
    const promo = parsePromoCode(promoParam);
    if (promo) savePromoCode(promo);
  }, [isCloudMode, planParam, periodParam, promoParam]);

  /**
   * Cloud only: right after the trial starts, an admin headed for the
   * dashboard is offered the card trial (/start-trial) instead of the
   * "Trial activated" card, once. A sign-in on its way somewhere specific
   * (an OAuth consent, an install link) is left alone.
   */
  const offerCardTrial = (
    u: { id?: string; role?: string } | null | undefined,
    trial: { plan: string; expiresAt: string | null; trialDaysLeft: number },
  ): boolean => {
    if (!isCloudMode || redirectTo !== '/' || !u?.id) return false;
    const eligible = cardTrialEligible({
      isCloud: true,
      role: u.role,
      license: {
        plan: trial.plan,
        status: 'active',
        expiresAt: trial.expiresAt,
        trialDaysLeft: trial.trialDaysLeft,
      },
    });
    if (!eligible || readCardTrialPrompt(u.id) !== null) return false;
    writeCardTrialPrompt(u.id, 'shown');
    router.push(startTrialPath('signup_prompt'));
    return true;
  };

  /**
   * Cloud only: someone with a workspace who came from a plan button on the
   * pricing page wants to buy that plan, not a second account or trial. Sends
   * them where the purchase happens (see purchaseDestination); false when the
   * licence could not be read, and the caller carries on as before.
   */
  const goToPurchase = async (accessToken: string, u: { role?: string } | null | undefined): Promise<boolean> => {
    try {
      const status = await license.getStatus(accessToken);
      const target = purchaseDestination({ role: u?.role, license: status });
      if (u?.role !== 'ADMIN') {
        toast.show({
          title: tPlan('askAdmin.title'),
          description: tPlan('askAdmin.description'),
          tone: 'info',
          durationMs: 9000,
        });
      } else if (target === '/settings/license') {
        toast.show({
          title: tPlan('alreadyHavePlan.title'),
          description: tPlan('alreadyHavePlan.description'),
          tone: 'info',
          durationMs: 9000,
        });
      }
      router.replace(target);
      return true;
    } catch {
      return false;
    }
  };

  // Already signed in when the pricing page's plan button opened sign-up: the
  // site cannot see the Cloud session, so this is where it is recognised.
  useEffect(() => {
    if (sessionLoading || !infoLoaded || arrivalChecked.current) return;
    arrivalChecked.current = true;
    if (!isCloudMode || !hasPlanIntent || ssoCode || redirectTo !== '/' || !sessionToken || !sessionUser) return;
    setHandingOff(true);
    // A session that no longer works (expired token) signs out on the 401 and
    // gets the form back.
    void goToPurchase(sessionToken, sessionUser).then((ok) => {
      if (!ok) setHandingOff(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLoading, infoLoaded]);

  /**
   * After signing in to a workspace that already had its licence: on to the
   * purchase when the visitor came from a plan button, otherwise where they
   * were going.
   */
  const afterSignIn = async (accessToken: string, u: { role?: string } | null | undefined) => {
    if (isCloudMode && hasPlanIntent && redirectTo === '/' && (await goToPurchase(accessToken, u))) return;
    goTo(redirectTo);
  };

  // Signed in on the authorization page a short while ago (connecting
  // Claude, ChatGPT, …): offer to continue as that account instead of asking
  // for the password again. Offered, never automatic; signing out forgets it.
  const [recent, setRecent] = useState<{ email: string; name: string | null } | null>(null);
  const [recentContinuing, setRecentContinuing] = useState(false);
  useEffect(() => {
    // Not on sign-up: isRegister is only set from ?mode after the first render.
    if (sessionLoading || sessionToken || ssoCode || socialCode || isRegister || modeParam === 'register') return;
    let cancelled = false;
    void recentSignIn.who().then((who) => {
      if (!cancelled) setRecent(who);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionLoading, sessionToken]);
  const continueAsRecent = async () => {
    setRecentContinuing(true);
    setError('');
    try {
      const result = await recentSignIn.continue();
      login(result.accessToken, result.user);
      await afterSignIn(result.accessToken, result.user);
    } catch {
      // Expired, revoked or signed out elsewhere: the form is still there.
      setRecent(null);
      setRecentContinuing(false);
    }
  };

  // `?verify=invite`: the accept-invite page created a Cloud account that
  // still has to enter its email code. Its session was handed over in this
  // tab; the code step below is the one a password sign-up uses.
  const inviteHandoverRead = useRef(false);
  useEffect(() => {
    if (verifyParam !== 'invite' || inviteHandoverRead.current) return;
    inviteHandoverRead.current = true;
    const handedOver = takeInviteEmailCodeSession();
    if (!handedOver) return;
    setAuthToken(handedOver.accessToken);
    setStoredUser(handedOver.user);
    setUserEmail(handedOver.user.email);
    setJoinedByInvite(true);
    setResendCooldown(60);
    setSetupStep('verify-email');
  }, [verifyParam]);

  // Surface a failure the SSO callback redirected back with.
  useEffect(() => {
    if (errorParam) setError(errorParam);
  }, [errorParam]);

  // Trade the one-time code from the sign-in redirect for a session. The code
  // is single-use and lives 30 seconds; the token itself never travels in a URL.
  //
  // Guarded by a ref rather than the usual `cancelled` flag, because the code
  // is spent by the REQUEST, not by what we do with the response. Under React
  // StrictMode the effect runs twice: the first call burns the code, its
  // result is discarded as stale, and the second call reports "invalid or
  // expired" for a sign-in that actually succeeded. The same race can strand a
  // user on any remount. Recording the code before awaiting makes the exchange
  // happen at most once per code.
  const exchangedCode = useRef<string | null>(null);
  useEffect(() => {
    if (!ssoCode || exchangedCode.current === ssoCode) return;
    exchangedCode.current = ssoCode;
    (async () => {
      try {
        const result = await sso.exchange(ssoCode);
        if (!result.accessToken) {
          setError(result.error || t('errors.codeInvalid'));
          setSsoExchanging(false);
          return;
        }
        login(result.accessToken, result.user);
        if (returningToAuthorization) clearAuthorizationReturn();
        // A full page load for the reason given at goTo.
        window.location.replace(redirectTo);
      } catch (err: any) {
        setError(err.message || t('errors.signInFailed'));
        setSsoExchanging(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ssoCode]);

  /**
   * Everything after the identity is settled, for a password sign-in and a
   * social one alike: email verification, the cloud licence step (trial or
   * card trial), then the destination.
   */
  const finishSignIn = async (
    result: { accessToken: string; user: any },
    needsLicenseSetup: boolean,
  ) => {
    // Check if email needs verification
    if (!result.user.emailVerified) {
      setAuthToken(result.accessToken);
      setStoredUser(result.user);
      setUserEmail(result.user.email);
      setIsFirstUserFlag(needsLicenseSetup);
      setResendCooldown(60);
      setSetupStep('verify-email');
    } else {
      login(result.accessToken, result.user);
      if (isCloudMode && needsLicenseSetup && returningToAuthorization) {
        await license.activateTrial(result.accessToken).catch(() => undefined);
        goTo(redirectTo);
      } else if (isCloudMode && needsLicenseSetup) {
        // Cloud mode: auto-activate trial for verified users
        setAuthToken(result.accessToken);
        try {
          const trialResult = await license.activateTrial(result.accessToken);
          if (offerCardTrial(result.user, trialResult)) return;
          // "Trial Activated!" only for a trial started just now. A workspace
          // that already holds a licence (a running trial, a paid plan) goes
          // straight in, instead of being told it has "0 days" left.
          if (!trialResult.trialStarted) {
            await afterSignIn(result.accessToken, result.user);
            return;
          }
          setTrialDaysLeft(trialResult.trialDaysLeft);
          setSetupStep('trial-activated');
        } catch {
          goTo(redirectTo);
        }
      } else if (needsLicenseSetup) {
        setAuthToken(result.accessToken);
        setSetupStep('license-choice');
      } else {
        await afterSignIn(result.accessToken, result.user);
      }
    }
  };

  // The same, for a social sign-in (Google, Microsoft, GitHub). Waits for the
  // server info: the licence step that follows depends on the deployment.
  const exchangedSocialCode = useRef<string | null>(null);
  useEffect(() => {
    if (!socialCode || !infoLoaded || sessionLoading || exchangedSocialCode.current === socialCode) return;
    exchangedSocialCode.current = socialCode;
    // The code works once. Take it out of the address bar straight away, so a
    // reload or the Back button does not spend it again and show "expired" to
    // someone who is in fact signed in.
    const url = new URL(window.location.href);
    url.searchParams.delete('social');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}`);
    (async () => {
      try {
        const result = await social.exchange(socialCode);
        // A new account's address is verified by the provider: this is the
        // moment an email sign-up reaches when the code is entered.
        if (result.isNewUser) pushSignUpVerified(String(result.user?.id ?? socialCode), 'social');
        await finishSignIn(result, !!result.needsLicenseSetup);
      } catch (err: any) {
        // A spent code with a live session: this browser already signed in
        // with it (an old tab, a bookmark). Carry on rather than alarm.
        if (sessionToken) {
          goTo(redirectTo);
          return;
        }
        setError(err.message || t('errors.signInFailed'));
        setSsoExchanging(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [socialCode, infoLoaded, sessionLoading]);

  /**
   * "Continue with <provider>": off to the provider, as a full navigation.
   * False when it could not start (the error is shown).
   */
  const startSocial = async (provider: string): Promise<boolean> => {
    setError('');
    setSocialStarting(provider);
    try {
      if (isCloudMode) captureSignupAttribution();
      const attribution = isCloudMode ? getSignupAttribution() : undefined;
      const { authorizationUrl } = await social.start(provider, redirectTo, attribution);
      window.location.assign(authorizationUrl);
      return true;
    } catch (err: any) {
      setError(err.message || t('errors.socialUnavailable'));
      setSocialStarting(null);
      return false;
    }
  };

  // Arrived with `?continueWith=<provider>`: already signed in here, go on;
  // otherwise start that provider's sign-in. Looked at once, after the
  // session and the server info are known; an unknown provider shows the form.
  const continueChecked = useRef(false);
  useEffect(() => {
    if (!continueWith || socialCode || ssoCode || !infoLoaded || sessionLoading || continueChecked.current) return;
    continueChecked.current = true;
    if (sessionToken) {
      goTo(redirectTo);
      return;
    }
    if (socialProviders.some((p) => p.id === continueWith)) {
      // Stays on "Signing you in…" while the browser leaves for the provider.
      void startSocial(continueWith).then((started) => {
        if (!started) setSsoExchanging(false);
      });
      return;
    }
    setSsoExchanging(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [continueWith, infoLoaded, sessionLoading]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      let needsLicenseSetup = false;
      let result: { accessToken: string; user: any };
      if (isRegister) {
        // Validate password strength
        const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^a-zA-Z0-9]).{8,}$/;
        if (!passwordRegex.test(password)) {
          setError(tSignUp('errors.passwordWeak'));
          setLoading(false);
          return;
        }
        // Validate confirm password
        if (password !== confirmPassword) {
          setError(tSignUp('errors.passwordMismatch'));
          setLoading(false);
          return;
        }
        if (!acceptTerms) {
          setError(tSignUp('errors.termsRequired'));
          setLoading(false);
          return;
        }
        // Captured on mount too; again here in case the form beat that.
        if (isCloudMode) captureSignupAttribution();
        const attribution = isCloudMode ? getSignupAttribution() : undefined;
        const turnstileToken = await turnstile.getToken();
        let regResult: Awaited<ReturnType<typeof auth.register>>;
        try {
          regResult = await auth.register(email, password, name, acceptTerms, attribution, turnstileToken);
        } catch (err) {
          // Attribution must never cost a sign-up: should the backend refuse
          // it (a key it does not know yet), sign up without it.
          if (!attribution || !(err instanceof ApiError) || err.status !== 400 || !JSON.stringify(err.body).includes('attribution')) {
            throw err;
          }
          // Refused by validation, so the Turnstile token was not used yet.
          regResult = await auth.register(email, password, name, acceptTerms, undefined, turnstileToken);
        }
        clearSignupAttribution();
        if (regResult.accessToken) {
          result = { accessToken: regResult.accessToken, user: regResult.user };
          needsLicenseSetup = !!regResult.isFirstUser;
        } else {
          // Cloud answers the same whether or not the address already has an
          // account. Signing in with what was just entered works only for the
          // account just created; otherwise the email says what to do.
          try {
            // A Turnstile token is good for one check: a fresh one for the sign-in.
            const loginResult = await auth.login(email, password, await turnstile.getToken());
            result = loginResult;
            needsLicenseSetup = !!loginResult.needsLicenseSetup;
            // A verified account can only be one that existed before this
            // sign-up: say so, rather than silently landing in a workspace
            // the person thought they were creating. Only someone who typed
            // the account's password sees this, so it reveals nothing.
            if (loginResult.user?.emailVerified) {
              toast.show({
                title: tSignUp('alreadyRegistered.title'),
                description: tSignUp('alreadyRegistered.description'),
                tone: 'info',
                durationMs: 9000,
              });
            }
          } catch {
            setUserEmail(email);
            setSetupStep('check-inbox');
            return;
          }
        }
      } else if (recoveryMode) {
        result = await recoveryApi.login(email, recoveryCode);
      } else {
        const loginResult = await auth.login(email, password, await turnstile.getToken());
        result = loginResult;
        needsLicenseSetup = !!loginResult.needsLicenseSetup;
      }

      await finishSignIn(result, needsLicenseSetup);
    } catch (err: any) {
      setError(err.message || t('errors.authFailed'));
    } finally {
      setLoading(false);
    }
  };

  /**
   * The address is verified, by the code or by the link in the email: sign in
   * and go on to the trial, the licence step or the destination.
   */
  const continueVerified = async () => {
    const verifiedUser = { ...storedUser, emailVerified: true };
    login(authToken, verifiedUser);

    if (joinedByInvite) {
      // The workspace the invitation was for already has its plan.
      goTo(redirectTo);
      return;
    }

    if (isCloudMode && returningToAuthorization) {
      // Verification already created the trial; the user is in the middle
      // of connecting an AI client, so take them straight back to approve.
      // No card-trial offer here: put before Approve it halved the share of
      // directory sign-ups that connected Claude (3 Oct 2026).
      goTo(redirectTo);
    } else if (isCloudMode) {
      // Cloud mode: auto-activate trial
      try {
        const trialResult = await license.activateTrial(authToken);
        if (offerCardTrial(storedUser, trialResult)) return;
        setTrialDaysLeft(trialResult.trialDaysLeft);
        setSetupStep('trial-activated');
      } catch {
        // Trial may already exist (e.g. returning user) — go to dashboard
        goTo(redirectTo);
      }
    } else if (isFirstUserFlag) {
      setSetupStep('license-choice');
    } else {
      goTo(redirectTo);
    }
  };

  const handleVerifyCode = async () => {
    setError('');
    setResendMessage('');
    setLoading(true);
    try {
      await auth.verifyEmail(verificationCode, authToken);
      // The Google Ads conversion (cloud only; a no-op without GTM).
      pushSignUpVerified(String(storedUser?.id ?? 'code'), 'code');
      // Email verified — now log in and proceed
      await continueVerified();
    } catch (err: any) {
      setError(err.message || tVerify('errors.invalid'));
    } finally {
      setLoading(false);
    }
  };

  /**
   * "I opened the link in the email": the link verifies the address without
   * this page hearing of it (it may have been opened on a phone, or in
   * another tab), and the code is then no longer needed. Asks the account
   * whether it is verified now, and goes on exactly as after a right code.
   * The conversion is not reported here: the page the link opened did that.
   */
  const handleOpenedLink = async () => {
    setError('');
    setResendMessage('');
    setCheckingLink(true);
    try {
      const me = await users.me(authToken);
      if (me?.emailVerified === true) {
        await continueVerified();
        return;
      }
      setError(tVerify('notVerifiedYet'));
    } catch (err) {
      // Cloud answers every request of an unverified account with 403 (the
      // verification endpoints aside), so that is "not yet", not a failure.
      setError(
        err instanceof ApiError && err.status === 403 ? tVerify('notVerifiedYet') : tVerify('errors.checkFailed'),
      );
    } finally {
      setCheckingLink(false);
    }
  };

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = setTimeout(() => setResendCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendCooldown]);

  const handleResendCode = async () => {
    if (resendCooldown > 0) return;
    setError('');
    setResendMessage('');
    try {
      const result = await auth.resendVerification(authToken);
      // "Email is already verified": the link in the email was opened
      // meanwhile, so no code was sent and none is needed.
      if (/already verified/i.test(result?.message ?? '')) {
        await continueVerified();
        return;
      }
      setResendMessage(tVerify('resent'));
      setResendCooldown(60);
    } catch (err: any) {
      setError(err.message || tVerify('errors.resendFailed'));
    }
  };

  const handlePersonalUse = async () => {
    setError('');
    setLoading(true);
    try {
      const result = await license.registerCommunity(authToken);
      setUserEmail(result.email);
      setSetupStep('license-email-sent');
    } catch (err: any) {
      setError(err.message || tLicense('errors.requestFailed'));
    } finally {
      setLoading(false);
    }
  };

  // A company starts on the Enterprise trial right away: it runs on this
  // instance, with no payment details and nothing sent anywhere.
  const handleCompanyUse = async () => {
    setError('');
    setLoading(true);
    try {
      await license.startBusinessTrial(authToken);
      goTo(redirectTo);
    } catch (err: any) {
      setError(err.message || tLicense('errors.trialFailed'));
      setLoading(false);
    }
  };

  const handleCommercialChoice = () => {
    setSetupStep('license-key');
  };

  const handleActivateLicense = async () => {
    setError('');
    setLoading(true);
    try {
      await license.setKey(licenseKey, authToken);
      goTo(redirectTo);
    } catch (err: any) {
      setError(err.message || tLicense('errors.activateFailed'));
      setLoading(false);
    }
  };

  const handleSkip = () => {
    goTo(redirectTo);
  };

  // ── Email Verification Step ─────────────────────────────────────────────

  if (handingOff) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--bg)]">
        <div className="text-sm text-[var(--text-2)]">{tPlan('opening')}</div>
      </div>
    );
  }

  if (setupStep === 'verify-email') {
    return (
      <div className={singleColumn}>
        <Card className="p-6">
          <div className="text-center mb-6">
            <div className="flex justify-center mb-4">
              <BrandMark />
            </div>
            <h1 className="text-xl font-semibold text-[var(--text)]">{tVerify('title')}</h1>
            <p className="text-[var(--text-2)] mt-1 text-sm">
              {tVerify.rich('sentTo', { email: userEmail, strong })}
            </p>
          </div>

          {error && <div className={alertDanger}>{error}</div>}

          {resendMessage && <div className={alertSuccess}>{resendMessage}</div>}

          {/* A form, so Enter in the code field verifies like the button does. */}
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!loading && verificationCode.length === 6) void handleVerifyCode();
            }}
          >
            <div>
              <label className="block text-sm font-medium mb-1 text-[var(--text)]">{tVerify('label')}</label>
              <input
                type="text"
                inputMode="numeric"
                // Lets iOS and Android offer the code from the email (Apple
                // Mail) or a message right above the keyboard.
                autoComplete="one-time-code"
                name="one-time-code"
                // No maxLength: the browser cuts a paste to that length before
                // onChange runs, so "504 452" (a space, as older emails showed
                // it) arrived as "504 45" and the code could not be submitted.
                // Keep the digits of whatever is pasted, then the first six.
                value={verificationCode}
                onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full text-center text-2xl tracking-[0.5em] font-mono h-12 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[var(--text)] placeholder:text-[var(--text-3)] outline-none transition-colors focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand-ring)]"
                autoFocus
              />
            </div>

            <Button
              type="submit"
              disabled={loading || verificationCode.length !== 6}
              className="w-full"
              size="lg"
            >
              {loading ? tVerify('verifying') : tVerify('submit')}
            </Button>
          </form>

          {/* The link in the same email verifies the address too, often on
              another device: then this page only needs to be told. */}
          <Button
            type="button"
            variant="secondary"
            size="lg"
            className="mt-3 w-full"
            onClick={handleOpenedLink}
            disabled={loading || checkingLink}
          >
            {checkingLink ? tVerify('checkingLink') : tVerify('openedLink')}
          </Button>

          <p className="text-center text-sm text-[var(--text-2)] mt-4">
            {tVerify('noCode')}{' '}
            <button
              onClick={handleResendCode}
              disabled={resendCooldown > 0}
              className="text-[var(--brand)] hover:underline font-medium disabled:opacity-50 disabled:no-underline disabled:cursor-not-allowed"
            >
              {resendCooldown > 0 ? tVerify('resendIn', { seconds: resendCooldown }) : tVerify('resend')}
            </button>
          </p>

          {/* Self-hosted does not enforce email verification server-side, so a
              verify step with no way past it (no SMTP configured) would be a
              dead end. Always let a self-hosted user skip: the first user goes
              on to set up the licence, everyone else straight into the app.
              Cloud still requires verification, so no skip there. */}
          {!isCloudMode && (
            <div className="text-center mt-3">
              <button
                onClick={() => {
                  login(authToken, storedUser);
                  if (isFirstUserFlag) {
                    setSetupStep('license-choice');
                  } else {
                    goTo(redirectTo);
                  }
                }}
                className="text-sm text-[var(--text-2)] hover:text-[var(--brand)] hover:underline"
              >
                {tVerify('skip')}
              </button>
            </div>
          )}
        </Card>
      </div>
    );
  }

  // ── Check Inbox Step (Cloud sign-up for an address we cannot sign in to) ──

  if (setupStep === 'check-inbox') {
    return (
      <div className={singleColumn}>
        <Card className="p-6">
          <div className="text-center mb-6">
            <div className="flex justify-center mb-4">
              <BrandMark />
            </div>
            <h1 className="text-xl font-semibold text-[var(--text)]">{tInbox('title')}</h1>
            <p className="text-[var(--text-2)] mt-1 text-sm">
              {tInbox.rich('sentTo', { email: userEmail, strong })}
            </p>
          </div>
          <p className="text-sm text-[var(--text-2)] mb-4">
            {tInbox('body')}
          </p>
          <Button
            onClick={() => {
              setSetupStep('auth');
              setIsRegister(false);
              setPassword('');
              setConfirmPassword('');
            }}
            className="w-full"
            size="lg"
          >
            {tInbox('back')}
          </Button>
          <p className="text-center text-sm text-[var(--text-2)] mt-4">
            <Link href="/forgot-password" className="text-[var(--brand)] hover:underline font-medium">
              {tInbox('forgotPassword')}
            </Link>
          </p>
        </Card>
      </div>
    );
  }

  // ── Trial Activated Step (Cloud Mode) ───────────────────────────────────

  if (setupStep === 'trial-activated') {
    return (
      <div className={singleColumn}>
        <Card className="p-6">
          <div className="text-center mb-6">
            <div className="flex justify-center mb-4">
              <BrandMark />
            </div>
            <h1 className="text-xl font-semibold text-[var(--text)]">{tTrial('title')}</h1>
            <p className="text-[var(--text-2)] mt-1 text-sm">
              {tTrial('subtitle')}
            </p>
          </div>

          <div className="text-center mb-4">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-[var(--t-success-bg)] mb-3">
              <svg className="w-6 h-6 text-[var(--t-success-fg)]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            </div>
            <p className="text-sm text-[var(--text-2)]">
              {tTrial.rich('daysLeft', { days: trialDaysLeft, strong })}
            </p>
          </div>

          <div className="bg-[var(--surface-2)] rounded-[9px] p-4 mb-4">
            <p className="text-xs font-medium text-[var(--text-3)] mb-2">{tTrial('includes')}</p>
            <ul className="space-y-1.5 text-sm text-[var(--text-2)]">
              <li className="flex items-center gap-2">
                <span className="text-[var(--ok)]">&#10003;</span>{' '}
                {trialLimits ? tTrial('connectorsUpTo', { count: trialLimits.connectors }) : tTrial('connectorsAny')}
              </li>
              <li className="flex items-center gap-2">
                <span className="text-[var(--ok)]">&#10003;</span>{' '}
                {trialLimits ? tTrial('serversUpTo', { count: trialLimits.servers }) : tTrial('serversAny')}
              </li>
              <li className="flex items-center gap-2">
                <span className="text-[var(--ok)]">&#10003;</span>{' '}
                {tTrial('seats', { count: trialLimits ? trialLimits.users : 1 })}
              </li>
              <li className="flex items-center gap-2">
                <span className="text-[var(--ok)]">&#10003;</span> {tTrial('auditLog')}
              </li>
            </ul>
          </div>

          <Button onClick={() => goTo(redirectTo)} className="w-full" size="lg">
            {tTrial('getStarted')}
          </Button>
        </Card>
      </div>
    );
  }

  // ── License Choice Step ─────────────────────────────────────────────────

  if (setupStep === 'license-choice') {
    return (
      <div className={singleColumn}>
        <Card className="p-6">
          <div className="text-center mb-6">
            <div className="flex justify-center mb-4">
              <BrandMark />
            </div>
            <h1 className="text-xl font-semibold text-[var(--text)]">{tLicense.rich('welcome', { brand })}</h1>
            <p className="text-[var(--text-2)] mt-1 text-sm">
              {tLicense('oneLastStep')}
            </p>
          </div>

          <h2 className="text-base font-semibold mb-2 text-center text-[var(--text)]">
            {tLicense.rich('question', { brand })}
          </h2>
          <p className="text-sm text-[var(--text-2)] mb-6 text-center">
            {tLicense('changeLater')}
          </p>

          {error && <div className={alertDanger}>{error}</div>}

          <div className="space-y-3">
            <button
              onClick={handlePersonalUse}
              disabled={loading}
              className="w-full border border-[var(--border)] rounded-[9px] p-4 text-left hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] transition-colors disabled:opacity-50"
            >
              <div className="font-medium text-sm text-[var(--text)]">{tLicense('personal.title')}</div>
              <div className="text-xs text-[var(--text-2)] mt-1">
                {tLicense('personal.description')}
              </div>
            </button>

            <button
              onClick={handleCompanyUse}
              disabled={loading}
              className="w-full border border-[var(--border)] rounded-[9px] p-4 text-left hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] transition-colors disabled:opacity-50"
            >
              <div className="font-medium text-sm text-[var(--text)]">{tLicense('company.title')}</div>
              <div className="text-xs text-[var(--text-2)] mt-1">
                {tLicense('company.description')}
              </div>
            </button>
          </div>

          <div className="mt-4 flex justify-between text-sm">
            <button
              onClick={handleCommercialChoice}
              className="text-[var(--text-2)] hover:text-[var(--brand)] hover:underline"
            >
              {tLicense('haveKey')}
            </button>
            <button
              onClick={handleSkip}
              className="text-sm text-[var(--text-2)] hover:text-[var(--brand)] hover:underline"
            >
              {tLicense('skipForNow')}
            </button>
          </div>
        </Card>
      </div>
    );
  }

  // ── License Email Sent Step ────────────────────────────────────────────

  if (setupStep === 'license-email-sent') {
    return (
      <div className={singleColumn}>
        <Card className="p-6">
          <div className="text-center mb-6">
            <div className="flex justify-center mb-4">
              <BrandMark />
            </div>
            <h1 className="text-xl font-semibold text-[var(--text)]">{tLicense('emailSent.title')}</h1>
            <p className="text-[var(--text-2)] mt-1 text-sm">
              {tLicense.rich('emailSent.sentTo', { email: userEmail, strong })}
            </p>
          </div>

          <p className="text-sm text-[var(--text-2)] mb-4">
            {tLicense('emailSent.body')}
          </p>

          {error && <div className={alertDanger}>{error}</div>}

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1 text-[var(--text)]">{tLicense('keyLabel')}</label>
              <input
                type="text"
                value={licenseKey}
                onChange={(e) => setLicenseKey(e.target.value.toUpperCase())}
                placeholder="AMCP-XXXX-XXXX-XXXX-XXXX"
                className={cn(inputClass, 'font-mono tracking-wider')}
              />
            </div>

            <Button
              onClick={handleActivateLicense}
              disabled={loading || !licenseKey}
              className="w-full"
              size="lg"
            >
              {loading ? tLicense('activating') : tLicense('submit')}
            </Button>
          </div>

          <div className="flex justify-between mt-4 text-sm">
            <p className="text-[var(--text-2)]">
              {tLicense('emailSent.noEmail')}
            </p>
            <button
              onClick={handleSkip}
              className="text-[var(--text-2)] hover:text-[var(--brand)] hover:underline whitespace-nowrap ml-2"
            >
              {tLicense('skip')}
            </button>
          </div>
        </Card>
      </div>
    );
  }

  // ── License Key Entry Step ──────────────────────────────────────────────

  if (setupStep === 'license-key') {
    return (
      <div className={singleColumn}>
        <Card className="p-6">
          <div className="text-center mb-6">
            <div className="flex justify-center mb-4">
              <BrandMark />
            </div>
            <h1 className="text-xl font-semibold text-[var(--text)]">{tLicense('activate.title')}</h1>
            <p className="text-[var(--text-2)] mt-1 text-sm">
              {tLicense.rich('activate.subtitle', { brand })}
            </p>
          </div>

          <p className="text-sm text-[var(--text-2)] mb-4">
            {tLicense.rich('activate.available', {
              link: (chunks) => (
                <a
                  href={buildEnterpriseContactUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[var(--brand)] hover:underline font-medium"
                >
                  {chunks}
                </a>
              ),
            })}
          </p>

          {error && <div className={alertDanger}>{error}</div>}

          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium mb-1 text-[var(--text)]">{tLicense('keyLabel')}</label>
              <input
                type="text"
                value={licenseKey}
                onChange={(e) => setLicenseKey(e.target.value.toUpperCase())}
                placeholder="AMCP-XXXX-XXXX-XXXX-XXXX"
                className={cn(inputClass, 'font-mono tracking-wider')}
              />
            </div>

            <Button
              onClick={handleActivateLicense}
              disabled={loading || !licenseKey}
              className="w-full"
              size="lg"
            >
              {loading ? tLicense('activating') : tLicense('submit')}
            </Button>
          </div>

          <div className="flex justify-between mt-4 text-sm">
            <button
              onClick={() => setSetupStep('license-choice')}
              className="text-[var(--text-2)] hover:text-[var(--brand)] hover:underline"
            >
              {tLicense('back')}
            </button>
            <button
              onClick={handleSkip}
              className="text-[var(--text-2)] hover:text-[var(--brand)] hover:underline"
            >
              {tLicense('skipForNow')}
            </button>
          </div>
        </Card>
      </div>
    );
  }

  // ── Auth Form (Login / Register) ──────────────────────────────────────────

  // Cloud sign-up gets the two-column page with the trust panel. Everything
  // else (sign-in, self-hosted first-user setup) keeps the single card: a
  // self-hosted instance makes none of the Cloud claims (EU hosting, trial).
  const cloudSignup = isRegister && isCloudMode && !ssoExchanging;
  const emailFormFolded = isRegister && socialProviders.length > 0 && !emailFormOpen && !recoveryMode;

  const formCard = (
    <Card className={cloudSignup ? 'w-full max-w-[400px] p-6 sm:p-8' : 'p-6'}>
      <div className={cloudSignup ? 'mb-6' : 'text-center mb-6'}>
        <div className={cloudSignup ? 'mb-5 flex' : 'flex justify-center mb-4'}>
          <BrandMark />
        </div>
        <h1
          className={
            cloudSignup
              ? 'text-2xl font-semibold leading-tight tracking-[-0.015em] text-[var(--text)]'
              : 'text-xl font-semibold text-[var(--text)]'
          }
        >
          {cloudSignup ? tSignUp('cloudTitle') : isRegister ? tSignUp('title') : t('title')}
        </h1>
        <p className="text-[var(--text-2)] mt-1.5 text-sm leading-relaxed">
          {cloudSignup ? tSignUp('cloudSubtitle') : t('subtitle')}
        </p>
      </div>

      {/* A sign-up opened from an AI client's authorization page: say that
          the connection is finished right after, so nobody stops here. */}
      {isRegister && returningToAuthorization && !firstUserSetup && !ssoExchanging && (
        <p
          data-testid="authorization-step"
          className="mb-4 rounded-[9px] bg-[var(--brand-tint)] px-3 py-2.5 text-sm leading-relaxed text-[var(--text-2)]"
        >
          {authorizationClient
            ? tSignUp.rich('authorizationStep', { client: authorizationClient, strong })
            : tSignUp.rich('authorizationStepGeneric', { strong })}
        </p>
      )}

      {emailVerifiedParam === 'true' && (
        <div className={alertSuccess}>
          {t('emailVerified')}
        </div>
      )}

      {error && <div className={alertDanger}>{error}</div>}

      {ssoExchanging && (
        <p className="text-center text-sm text-[var(--text-2)] py-6">
          {t('signingIn')}
        </p>
      )}

      {!ssoExchanging && !recoveryMode && recent && (
        <div className="mb-4 space-y-2" data-testid="recent-sign-in">
          <Button type="button" className="w-full" onClick={continueAsRecent} disabled={recentContinuing}>
            {recentContinuing ? t('signingIn') : t('continueAs', { email: recent.email })}
          </Button>
          <p className="text-center text-[11.5px] leading-relaxed text-[var(--text-3)]">{t('continueAsHint')}</p>
        </div>
      )}

      {!ssoExchanging && !recoveryMode && socialProviders.length > 0 && (
        <div className="space-y-2 mb-4" data-testid="social-providers">
          {socialProviders.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => startSocial(p.id)}
              disabled={socialStarting !== null}
              className="flex items-center justify-center gap-2.5 w-full h-10 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] text-sm font-medium text-[var(--text)] hover:border-[var(--brand)] transition-colors disabled:opacity-60"
            >
              <ProviderMark type={p.id} />
              <span>
                {socialStarting === p.id ? t('redirecting') : t('continueWith', { provider: p.name })}
              </span>
            </button>
          ))}
          {isRegister && (
            <p className="text-[11.5px] leading-relaxed text-[var(--text-3)] text-center">
              {tSignUp.rich('socialConsent', {
                terms: (chunks) => (
                  <a href="https://anythingmcp.com/en/agb" target="_blank" rel="noopener noreferrer" className="underline">
                    {chunks}
                  </a>
                ),
                privacy: (chunks) => (
                  <a href="https://anythingmcp.com/datenschutz" target="_blank" rel="noopener noreferrer" className="underline">
                    {chunks}
                  </a>
                ),
              })}
            </p>
          )}
          {emailFormFolded ? (
            <button
              type="button"
              onClick={() => setEmailFormOpen(true)}
              className="flex items-center justify-center gap-2.5 w-full h-10 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] text-sm font-medium text-[var(--text)] hover:border-[var(--brand)] transition-colors"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="5" width="18" height="14" rx="2" />
                <path d="m3 7 9 6 9-6" />
              </svg>
              <span>{tSignUp('continueWithEmail')}</span>
            </button>
          ) : (
            <div className="flex items-center gap-3 pt-1">
              <div className="h-px flex-1 bg-[var(--border)]" />
              <span className="text-[11.5px] text-[var(--text-3)]">{t('orUseEmail')}</span>
              <div className="h-px flex-1 bg-[var(--border)]" />
            </div>
          )}
        </div>
      )}

      {!ssoExchanging && !isRegister && ssoProviders.length > 0 && (
        <div className="space-y-2 mb-4">
          {ssoProviders.map((p) => (
            <a
              key={p.startUrl}
              href={p.startUrl}
              className="flex items-center justify-center gap-2.5 w-full h-10 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] text-sm font-medium text-[var(--text)] hover:border-[var(--brand)] transition-colors"
            >
              <ProviderMark type={p.type} />
              <span>{p.name}</span>
            </a>
          ))}
          <div className="flex items-center gap-3 pt-1">
            <div className="h-px flex-1 bg-[var(--border)]" />
            <span className="text-[11.5px] text-[var(--text-3)]">{t('or')}</span>
            <div className="h-px flex-1 bg-[var(--border)]" />
          </div>
        </div>
      )}

      <form
        className={`space-y-4${ssoExchanging || emailFormFolded ? ' hidden' : ''}`}
        onSubmit={handleSubmit}
      >
        {isRegister && (
          <div>
            <label htmlFor="auth-name" className="block text-sm font-medium mb-1 text-[var(--text)]">{tSignUp('name')}</label>
            <input
              id="auth-name"
              name="name"
              type="text"
              autoComplete="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={tSignUp('namePlaceholder')}
              className={cn(inputClass, cloudSignup && 'h-[42px]')}
              required
            />
          </div>
        )}

        <div>
          <label htmlFor="auth-email" className="block text-sm font-medium mb-1 text-[var(--text)]">
            {t('email')}
          </label>
          <input
            id="auth-email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={cloudSignup ? 'you@company.com' : 'admin@example.com'}
            className={cn(inputClass, cloudSignup && 'h-[42px]')}
            required
          />
        </div>

        <div className={recoveryMode ? 'hidden' : undefined}>
          <label htmlFor="auth-password" className="block text-sm font-medium mb-1 text-[var(--text)]">{t('password')}</label>
          <input
            id="auth-password"
            name="password"
            type="password"
            autoComplete={isRegister ? 'new-password' : 'current-password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('passwordPlaceholder')}
            className={cn(inputClass, cloudSignup && 'h-[42px]')}
            // A hidden field that is still `required` blocks submission with
            // a validation bubble the user cannot see or reach.
            required={!recoveryMode}
            minLength={8}
          />
          {isRegister && password.length > 0 && (
            <ul className="mt-1.5 space-y-0.5 text-xs">
              {[
                [password.length >= 8, tSignUp('rules.length')],
                [/[A-Z]/.test(password), tSignUp('rules.uppercase')],
                [/[a-z]/.test(password), tSignUp('rules.lowercase')],
                [/\d/.test(password), tSignUp('rules.number')],
                [/[^a-zA-Z0-9]/.test(password), tSignUp('rules.special')],
              ].map(([ok, label]) => (
                <li key={label as string} className={ok ? 'text-[var(--ok)]' : 'text-[var(--text-3)]'}>
                  {ok ? '✓' : '•'} {label as string}
                </li>
              ))}
            </ul>
          )}
        </div>

        {isRegister && (
          <>
            <div>
              <label htmlFor="auth-confirm-password" className="block text-sm font-medium mb-1 text-[var(--text)]">{tSignUp('confirmPassword')}</label>
              <input
                id="auth-confirm-password"
                name="confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder={tSignUp('confirmPasswordPlaceholder')}
                className={cn(inputClass, cloudSignup && 'h-[42px]')}
                required
                minLength={8}
              />
            </div>

            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={acceptTerms}
                onChange={(e) => setAcceptTerms(e.target.checked)}
                className="mt-0.5 accent-[var(--brand)]"
              />
              <span className="text-sm text-[var(--text-2)]">
                {tSignUp.rich(cloudSignup ? 'acceptTermsCloud' : 'acceptTerms', {
                  terms: (chunks) => (
                    <a
                      href="https://anythingmcp.com/en/agb"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[var(--brand)] hover:underline font-medium"
                    >
                      {chunks}
                    </a>
                  ),
                  privacy: (chunks) => (
                    <a
                      href="https://anythingmcp.com/datenschutz"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[var(--brand)] hover:underline font-medium"
                    >
                      {chunks}
                    </a>
                  ),
                })}
              </span>
            </label>
          </>
        )}

        {recoveryMode && (
          <div>
            <label htmlFor="auth-recovery-code" className="block text-sm font-medium mb-1 text-[var(--text)]">
              {t('recoveryCode')}
            </label>
            <input
              id="auth-recovery-code"
              name="recovery-code"
              type="text"
              autoComplete="one-time-code"
              spellCheck={false}
              value={recoveryCode}
              onChange={(e) => setRecoveryCode(e.target.value)}
              placeholder="XXXXX-XXXXX"
              className={`${inputClass} tracking-widest uppercase`}
              required
            />
            <p className="text-xs text-[var(--text-2)] mt-1.5">
              {t('recoveryCodeHint')}
            </p>
          </div>
        )}

        {turnstile.widget}
        <Button type="submit" disabled={loading} className={cn('w-full', cloudSignup && 'h-11 text-[15px] font-semibold')} size="lg">
          {loading
            ? t('loading')
            : cloudSignup
              ? tSignUp('submitCloud')
              : isRegister
                ? tSignUp('submit')
                : recoveryMode
                  ? t('submitRecovery')
                  : t('submit')}
        </Button>

        {cloudSignup && (
          <p className="text-center text-xs leading-relaxed text-[var(--text-3)]">
            <span aria-hidden>🔒 </span>{tSignUp('encrypted')}
          </p>
        )}
      </form>

      {!isRegister && (
        <p className="text-center text-sm mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
          {!recoveryMode && (
            <Link href="/forgot-password" className="text-[var(--text-2)] hover:text-[var(--brand)] hover:underline whitespace-nowrap">
              {t('forgotPassword')}
            </Link>
          )}
          {/*
            Always reachable, not just once a password has been refused: the
            situation this exists for is one where the identity provider is
            down, and an admin should not have to guess a wrong password
            first to be offered the way in.
          */}
          <button
            type="button"
            onClick={() => { setRecoveryMode(!recoveryMode); setError(''); }}
            className="text-[var(--text-2)] hover:text-[var(--brand)] hover:underline whitespace-nowrap"
          >
            {recoveryMode ? t('backToPassword') : t('useRecoveryCode')}
          </button>
        </p>
      )}

      {(registrationEnabled || isRegister) && (
        <p className="text-center text-sm text-[var(--text-2)] mt-3">
          {isRegister ? tSignUp('haveAccount') : t('noAccount')}{' '}
          <button
            onClick={() => { setIsRegister(!isRegister); setError(''); }}
            className="text-[var(--brand)] hover:underline font-medium"
          >
            {isRegister ? tSignUp('signIn') : t('register')}
          </button>
        </p>
      )}
    </Card>
  );

  if (cloudSignup) {
    return (
      <div className="grid w-full lg:min-h-dvh lg:grid-cols-2">
        <div className="flex items-center justify-center px-4 py-6 sm:py-10 lg:px-6 lg:py-12">{formCard}</div>
        <TrustPanel stats={trustStats} directoryListings={directoryListings} />
      </div>
    );
  }

  return (
    <div className={singleColumn}>
      {formCard}
      {infoLoaded && <TrustLine cloud={isCloudMode} />}
      {infoLoaded && !isRegister && <LanguageSwitcher variant="compact" />}
    </div>
  );
}

export default function LoginPage() {
  return (
    // <main>, not a <div>: this page sits outside AppShell, so without it the
    // document has no main landmark for a screen reader to jump to.
    <main className="min-h-dvh bg-[var(--bg)]">
      <Suspense>
        <LoginForm />
      </Suspense>
    </main>
  );
}
