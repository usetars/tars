import { PageSection } from './SettingsBlock';
import { EmptyRows } from './EmptyRows';

/**
 * Settings > Remote access (15.191 of design/b/settings.pen): the machines linked to this Tars, and the devices paired
 * with it. Both are empty until Tars can link one (DES-229): each section then takes its rows as children, and its
 * « Link a machine » or « Pair a device » as its action. No button is drawn before it leads somewhere.
 */
export const RemoteAccessSection = () => (
  <div className="flex flex-col gap-[26px] max-[692px]:gap-5">
    <section data-remote-access="machines">
      <PageSection title="Machines"><EmptyRows>No machine linked yet.</EmptyRows></PageSection>
    </section>
    <section data-remote-access="devices">
      <PageSection title="Paired devices"><EmptyRows>No device paired yet.</EmptyRows></PageSection>
    </section>
  </div>
);
