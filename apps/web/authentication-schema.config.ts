import { betterAuth } from 'better-auth/minimal';
import { authenticationOptions } from './src/server-adapters/authentication/options';

export const auth = betterAuth(authenticationOptions);
