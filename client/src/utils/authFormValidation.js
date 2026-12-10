export function validateAuthForm(form) {
  const invalid = form.querySelector('input:invalid');
  if (!invalid) return '';

  invalid.focus();
  if (invalid.validity.typeMismatch) return 'auth_email_invalid';
  if (invalid.validity.tooShort) return 'err_password_min';
  return 'auth_required_fields';
}
