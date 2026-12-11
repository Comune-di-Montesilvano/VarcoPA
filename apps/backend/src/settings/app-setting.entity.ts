import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'app_settings' })
export class AppSetting {
  @PrimaryColumn({ type: 'text' })
  key!: string;

  /** JSON; per i segreti e' la stringa cifrata `v1:<kid>:<nonce>:<ct>`. */
  @Column({ type: 'jsonb' })
  value!: object | string | number | boolean | null;

  @Column({ type: 'boolean', default: false })
  encrypted!: boolean;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;

  @Column({ name: 'updated_by', type: 'text', nullable: true })
  updatedBy!: string | null;
}
