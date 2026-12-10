import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import GoogleSignInButton from './GoogleSignInButton';

test('a blocked Google script does not report a failed sign-in attempt', async () => {
  const previousClientId = process.env.REACT_APP_GOOGLE_CLIENT_ID;
  process.env.REACT_APP_GOOGLE_CLIENT_ID = 'test.apps.googleusercontent.com';
  const onError = jest.fn();
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  render(<GoogleSignInButton locale="en" label="Sign in with Google" width="300" onError={onError} />);

  try {
    const script = document.querySelector('script[src*="accounts.google.com/gsi/client"]');
    await act(async () => fireEvent.error(script));
    expect(script).not.toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    warning.mockRestore();
    if (previousClientId === undefined) delete process.env.REACT_APP_GOOGLE_CLIENT_ID;
    else process.env.REACT_APP_GOOGLE_CLIENT_ID = previousClientId;
  }
});

test('loads and renders Google sign-in in the UI language and keeps the credential callback on switch', async () => {
  const previousClientId = process.env.REACT_APP_GOOGLE_CLIENT_ID;
  process.env.REACT_APP_GOOGLE_CLIENT_ID = 'test.apps.googleusercontent.com';
  const onSuccess = jest.fn();
  const onError = jest.fn();
  const initialize = jest.fn();
  const renderButton = jest.fn((container) => {
    const frame = document.createElement('iframe');
    frame.title = '使用 Google 账号登录';
    container.appendChild(frame);
  });
  window.google = { accounts: { id: { initialize, renderButton } } };
  const button = (locale, label) => (
    <GoogleSignInButton locale={locale} label={label} width="300" onSuccess={onSuccess} onError={onError} />
  );
  const view = render(button('en', 'Sign in with Google'));
  const script = document.querySelector('script[src*="accounts.google.com/gsi/client"]');
  try {
    expect(new URL(script.src).searchParams.get('hl')).toBe('en');
    await act(async () => fireEvent.load(script));
    expect(renderButton).toHaveBeenLastCalledWith(expect.any(HTMLElement), expect.objectContaining({ locale: 'en', width: '300' }));
    expect(view.container.querySelector('iframe')).toHaveAttribute('title', 'Sign in with Google');
    const englishHost = renderButton.mock.calls[0][0];

    view.rerender(button('fr', 'Se connecter avec Google'));
    expect(renderButton).toHaveBeenLastCalledWith(expect.any(HTMLElement), expect.objectContaining({ locale: 'fr' }));
    await waitFor(() => expect(view.container.querySelector('iframe')).toHaveAttribute('title', 'Se connecter avec Google'));
    englishHost.appendChild(document.createElement('iframe'));
    expect(view.container.querySelectorAll('iframe')).toHaveLength(1);
    expect(initialize).toHaveBeenCalledTimes(1);
    initialize.mock.calls[0][0].callback({ credential: 'google-test-credential' });
    expect(onSuccess).toHaveBeenCalledWith('google-test-credential');
    expect(onError).not.toHaveBeenCalled();
  } finally {
    script?.remove();
    delete window.google;
    if (previousClientId === undefined) delete process.env.REACT_APP_GOOGLE_CLIENT_ID;
    else process.env.REACT_APP_GOOGLE_CLIENT_ID = previousClientId;
  }
});
