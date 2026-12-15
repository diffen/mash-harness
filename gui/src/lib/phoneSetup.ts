export type Status = {
  running: boolean;
  restoring?: boolean;
  failure?: string;
  ready: boolean;
  pairing: boolean;
  pairingSeconds?: number | null;
  devices: { id: string; name: string }[];
  origin?: string;
  qr?: string;
  phone?: string;
  phrase?: string;
};

const dns = "https://login.tailscale.com/admin/dns";
type Guide = { title: string; text: string; label?: string; url?: string; manual?: boolean };
export function guidance(step: string): Guide | undefined {
  switch (step) {
    case "":
    case "closing":
      return undefined;
    case "update":
      return {
        title: "Update Tailscale on this computer",
        text: "Mash needs Tailscale 1.106.4 or later. Install the update from the App Store or the Tailscale website.",
        label: "Download Tailscale",
        url: "https://tailscale.com/download",
      };
    case "busy":
      return {
        title: "Tailscale is not responding",
        text: "Wait a moment. If this continues, quit and reopen Tailscale on this computer.",
      };
    case "starting":
      return {
        title: "Mash is still starting",
        text: "Wait a moment while mash gets ready. If this continues, restart mash.",
      };
    case "incompatible":
      return {
        title: "Update mash on this computer",
        text: "Install the latest version of mash, then open it again.",
        manual: true,
      };
    case "expired":
      return {
        title: "Pairing ended",
        text: "Try again. When the QR code appears, open the mash icon on your phone or scan the code.",
        manual: true,
      };
    case "compare":
      return {
        title: "The pairing code changed",
        text: "Check the latest code on both screens before you approve the phone.",
        manual: true,
      };
    case "cleanup":
      return {
        title: "Closing the previous connection",
        text: "Mash will try again in a moment. You can leave your Tailscale settings as they are.",
      };
    case "sharing":
      return {
        title: "This computer is already sharing through Tailscale",
        text: "If you set up sharing in Tailscale, stop sharing with Serve or Funnel before you continue. Otherwise, ask the person who set it up for help.",
      };
    case "account":
      return {
        title: "Sign in to Tailscale with your own account",
        text: "On this computer, switch to the same personal Tailscale account you use on your phone.",
      };
    case "binding":
      return {
        title: "Your saved phones belong to a different setup",
        text: "Return to the original computer, Tailscale account and mash data folder. To use this setup instead, remove the saved phones and approve them again.",
        manual: true,
      };
    case "disconnected":
      return {
        title: "The private connection stopped",
        text: "Open Tailscale on this computer and make sure it is connected.",
        manual: true,
      };
    case "install":
      return {
        title: "Install Tailscale on this computer",
        text: "Download Tailscale for this computer. Open it, sign in and allow the VPN connection. On your phone, install Tailscale from the App Store or Google Play and sign in with the same account.",
        label: "Download Tailscale",
        url: "https://tailscale.com/download",
      };
    case "connect":
      return {
        title: "Connect this computer to Tailscale",
        text: "Open the Tailscale app on this computer, sign in and turn it on.",
      };
    case "phone":
      return {
        title: "Connect your phone to Tailscale",
        text: "Install Tailscale from the App Store or Google Play. Sign in with the same account as this computer. Allow the VPN connection and turn it on. If you already did this, check that both devices are on the same private network.",
      };
    case "dns":
      return {
        title: "Give this computer a private address",
        text: "In Tailscale DNS settings, turn on MagicDNS. If you cannot change this setting, ask your Tailscale administrator.",
        label: "Open DNS settings",
        url: dns,
      };
    case "https":
      return {
        title: "Enable HTTPS",
        text: "HTTPS lets the phone verify this computer and keeps the connection private. In Tailscale DNS settings, select Enable HTTPS under HTTPS Certificates. The certificate makes the computer’s full network name public. Your mash data stays private. If you cannot change this setting, ask your Tailscale administrator.",
        label: "Open DNS settings",
        url: dns,
      };
    case "failed":
    default:
      // An unrecognized error can contain internal or private information.
      return {
        title: "Phone access could not start",
        text: "If this continues, restart mash.",
        manual: true,
      };
  }
}
