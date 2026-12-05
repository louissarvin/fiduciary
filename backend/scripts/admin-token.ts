import jwt from 'jsonwebtoken';
import { env } from '../src/config/main-config.ts';

console.log(jwt.sign({}, env.JWT_SECRET, { algorithm: 'HS256', subject: 'admin', audience: 'fiduciary', expiresIn: '12h' }));
