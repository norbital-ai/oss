// The suite's guest runner where a test composes a host itself (`HostPorts.guests`, `GuestIsolates`): fuselage-cli's
// `node_guests`, which fuselage-server and `fuselage dev` run on (Fuselage carries none).
import { node_guests } from '@norbital-ai/host-api/node';

export const guests = node_guests();
