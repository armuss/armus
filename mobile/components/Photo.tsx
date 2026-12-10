import { Image, type ImageProps } from 'expo-image';

type Props = Omit<ImageProps, 'source'> & { uri: string | null | undefined };

/**
 * A photo from the network (teacher and student pictures, chat images).
 * Kept in memory and on disk after the first load, decoded off the main
 * thread, and faded in - so lists scroll without photos flashing or
 * loading again. Uploads always get a new file name, so a cached photo is
 * never a stale one.
 */
export default function Photo({ uri, contentFit = 'cover', transition = 150, cachePolicy = 'memory-disk', ...rest }: Props) {
  return <Image source={uri ? { uri } : null} contentFit={contentFit} transition={transition} cachePolicy={cachePolicy} {...rest} />;
}
