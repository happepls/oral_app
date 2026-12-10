import React, { useEffect, useRef, useState } from 'react';

let sdkLoad;

function loadGoogleIdentity(locale) {
  if (!sdkLoad) {
    sdkLoad = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `https://accounts.google.com/gsi/client?hl=${encodeURIComponent(locale)}`;
      script.async = true;
      script.onload = () => {
        const identity = window.google?.accounts?.id;
        if (identity) resolve(identity);
        else {
          script.remove();
          reject(new Error('Google Identity Services unavailable'));
        }
      };
      script.onerror = () => {
        script.remove();
        reject(new Error('Google Identity Services failed to load'));
      };
      document.head.appendChild(script);
    }).catch(error => {
      sdkLoad = undefined;
      throw error;
    });
  }
  return sdkLoad;
}

export default function GoogleSignInButton({ locale, label, width, onSuccess, onError }) {
  const clientId = process.env.REACT_APP_GOOGLE_CLIENT_ID;
  const initialLocale = useRef(locale);
  const callbacks = useRef({ onSuccess, onError });
  callbacks.current = { onSuccess, onError };
  const container = useRef(null);
  const [identity, setIdentity] = useState(null);

  useEffect(() => {
    if (!clientId) return undefined;
    let active = true;
    loadGoogleIdentity(initialLocale.current).then(sdk => {
      if (!active) return;
      sdk.initialize({
        client_id: clientId,
        callback: response => {
          if (!active) return;
          if (response?.credential) callbacks.current.onSuccess(response.credential);
          else callbacks.current.onError();
        },
      });
      setIdentity(sdk);
    }).catch(() => {
      // A blocked SDK leaves email and phone sign-in available. The error
      // callback is reserved for an actual Google credential attempt.
      if (active) console.warn('Google sign-in is unavailable.');
    });
    return () => { active = false; };
  }, [clientId]);

  useEffect(() => {
    const element = container.current;
    if (!identity || !element) return undefined;
    const buttonHost = document.createElement('div');
    element.appendChild(buttonHost);

    const labelFrame = () => {
      const frame = buttonHost.querySelector('iframe');
      if (frame && frame.title !== label) frame.title = label;
    };
    // GIS creates the iframe asynchronously. Its outer accessible title can
    // use the SDK's initial language even when renderButton localizes its body.
    const observer = new MutationObserver(labelFrame);
    observer.observe(buttonHost, { childList: true, subtree: true, attributeFilter: ['title'] });
    identity.renderButton(buttonHost, {
      type: 'standard', theme: 'outline', size: 'large', text: 'signin_with',
      shape: 'rectangular', logo_alignment: 'left', locale, width,
    });
    labelFrame();

    return () => {
      observer.disconnect();
      buttonHost.remove();
    };
  }, [identity, label, locale, width]);

  return <div ref={container} className="h-10" />;
}
