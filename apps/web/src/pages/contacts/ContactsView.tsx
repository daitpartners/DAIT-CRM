import { useStoredFlag } from '../../hooks/useStoredFlag';
import { useT } from '../../i18n/useT';

/**
 * Decision 7 (lead per person, 28 Nov 2026): the Contacts screen and the company page's Contacts tab open on
 * Customers and switch to All people. One choice per viewer for both screens, remembered in this browser
 * (localStorage, try/catch in useStoredFlag); without storage they open on Customers.
 */
export const CONTACTS_VIEW_KEY = 'dait-contacts-all-people';

/** [allPeople, setAllPeople]: false = the Customers view (the default). */
export function useContactsView() {
  return useStoredFlag(CONTACTS_VIEW_KEY, false);
}

/** The Customers / All people switch: the Tasks page's `.seg` of buttons, small. */
export function ContactsViewSwitch({ allPeople, onChange }: { allPeople: boolean; onChange: (allPeople: boolean) => void }) {
  const t = useT();
  return (
    <div className="seg" role="group" aria-label={t('Contacts view')}>
      <button type="button" className={allPeople ? 'btn sm' : 'btn sm primary'} aria-pressed={!allPeople} onClick={() => onChange(false)}>
        {t('Customers')}
      </button>
      <button type="button" className={allPeople ? 'btn sm primary' : 'btn sm'} aria-pressed={allPeople} onClick={() => onChange(true)}>
        {t('All people')}
      </button>
    </div>
  );
}

/** Marks a customer wherever they are listed (both views). */
export function CustomerBadge() {
  const t = useT();
  return (
    <>
      {' '}
      <span className="badge b-purple">{t('Customer')}</span>
    </>
  );
}
