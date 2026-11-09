import { betterAuth } from 'better-auth/minimal';
import { authenticationOptions } from './src/server/authentication/options';

export const auth = betterAuth(authenticationOptions);
